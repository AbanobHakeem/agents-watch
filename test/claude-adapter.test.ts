// End-to-end over real files and real file watching, so CI checks it on every platform.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import { Store } from '../src/core/store.ts';
import { agentPaths } from '../src/platform/paths.ts';
import { ProcessScanner } from '../src/platform/processes.ts';

async function until<T>(fn: () => T | undefined, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 50));
  }
}

const assistant = (id: string, text: string) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: new Date().toISOString(),
    message: {
      id,
      model: 'claude-test',
      usage: { input_tokens: 1, output_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 },
      content: [{ type: 'text', text }],
    },
  }) + '\n';

test('picks up a session, its transcript, and new lines as they are written', { timeout: 30_000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-claude-'));
  const paths = agentPaths({ platform: process.platform, home: root, env: {} }).claude;
  const cwd = path.join(root, 'work', 'shop-api');
  const sessionId = '11111111-2222-3333-4444-555555555555';
  const projectDir = path.join(paths.projects, 'some-project-folder');
  await fs.mkdir(paths.sessions, { recursive: true });
  await fs.mkdir(projectDir, { recursive: true });

  const transcript = path.join(projectDir, `${sessionId}.jsonl`);
  await fs.writeFile(
    transcript,
    JSON.stringify({ type: 'ai-title', aiTitle: 'Fix rounding' }) +
      '\n' +
      // One message split over two lines: tokens must be counted once.
      assistant('msg_1', 'Looking at it') +
      assistant('msg_1', 'Still the same message'),
  );
  await fs.writeFile(path.join(paths.sessions, `${process.pid}.key`), 'secret, must never be read');
  await fs.writeFile(
    path.join(paths.sessions, `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId, cwd, startedAt: Date.now(), status: 'idle', name: 'fallback' }),
  );

  const store = new Store();
  const scanner = new ProcessScanner(60_000);
  const adapter = new ClaudeAdapter(store, scanner, paths);
  adapter.start();

  try {
    const id = `claude:${sessionId}`;
    const agent = await until(() => (store.get(id)?.title === 'Fix rounding' ? store.get(id) : undefined));
    assert.equal(store.list().length, 1);
    assert.equal(agent.project, 'shop-api');
    assert.equal(agent.model, 'claude-test');
    assert.equal(agent.status, 'waiting');
    assert.equal(agent.tokens.output, 10);
    assert.equal(agent.contextTokens, 101);

    // History was loaded quietly; new lines are announced.
    const announced: string[] = [];
    store.on('event', (e) => announced.push(e.summary));
    await fs.appendFile(transcript, assistant('msg_2', 'Done, tests pass'));
    await until(() => store.get(id)?.lastAction === 'Done, tests pass');
    assert.deepEqual(announced, ['Done, tests pass']);
    assert.equal(store.get(id)?.tokens.output, 20);

    await fs.writeFile(
      path.join(paths.sessions, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId, cwd, status: 'busy' }),
    );
    await until(() => store.get(id)?.status === 'running');

    // Subagents appear under the session; a nested one under the subagent that started it.
    const subagents = path.join(projectDir, sessionId, 'subagents');
    await fs.mkdir(subagents, { recursive: true });
    const spawnCall = JSON.stringify({
      type: 'assistant',
      timestamp: new Date().toISOString(),
      message: { id: 'sub_1', content: [{ type: 'tool_use', id: 'toolu_nested', name: 'Agent', input: {} }] },
    });
    await fs.writeFile(path.join(subagents, 'agent-a.jsonl'), spawnCall + '\n');
    await fs.writeFile(
      path.join(subagents, 'agent-a.meta.json'),
      JSON.stringify({ agentType: 'Explore', description: 'Find rounding', toolUseId: 'toolu_top' }),
    );
    await fs.writeFile(path.join(subagents, 'agent-b.jsonl'), assistant('sub_2', 'Nested work'));
    await fs.writeFile(
      path.join(subagents, 'agent-b.meta.json'),
      JSON.stringify({ agentType: 'web-fetch', toolUseId: 'toolu_nested', finished: true }),
    );
    // A subagent appears on the next process scan.
    await scanner.scan();
    await until(() => store.get(`${id}:agent-a`) && store.get(`${id}:agent-b`)?.parentId === `${id}:agent-a`);
    assert.equal(store.get(`${id}:agent-a`)?.parentId, id);
    assert.equal(store.get(`${id}:agent-a`)?.role, 'Explore');
    assert.equal(store.get(`${id}:agent-a`)?.title, 'Find rounding');
    assert.equal(store.get(`${id}:agent-a`)?.status, 'running');
    assert.equal(store.get(`${id}:agent-b`)?.status, 'finished');

    await fs.rm(path.join(paths.sessions, `${process.pid}.json`));
    await until(() => store.get(id)?.status === 'finished');
    await until(() => (scanner.emit('scan', scanner.agents), store.get(`${id}:agent-a`)?.status === 'finished'));
  } finally {
    await adapter.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});
