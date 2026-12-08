import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { codexStatus, describePatch, parseRolloutLine, userRequest } from '../src/adapters/codex-parse.ts';
import { Store } from '../src/core/store.ts';
import { agentPaths } from '../src/platform/paths.ts';
import { ProcessScanner } from '../src/platform/processes.ts';

const line = (type: string, payload: unknown, timestamp = new Date().toISOString()) =>
  JSON.stringify({ timestamp, type, payload }) + '\n';

test('strips the editor context the VS Code extension adds', () => {
  assert.equal(userRequest('# Context from my IDE setup:\n## Active file: a.ts\n## My request for Codex:\nfix it\n'), 'fix it');
  assert.equal(userRequest('fix it'), 'fix it');
});

test('tool calls, patches and failed commands', () => {
  const call = parseRolloutLine(
    line('response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"php artisan test"}' }),
  );
  assert.deepEqual(call?.events, [{ kind: 'tool_call', summary: 'Bash: php artisan test' }]);
  assert.equal(describePatch('*** Update File: app/User.php\n*** Add File: b.php\n'), 'Edit User.php (+1 more)');
  const out = (output: string) =>
    parseRolloutLine(line('response_item', { type: 'function_call_output', output }))?.events[0]?.kind;
  assert.equal(out('Chunk ID: 1\nProcess exited with code 0\n'), 'tool_result');
  assert.equal(out('Chunk ID: 1\nProcess exited with code 2\n'), 'error');
});

test('injected messages are left out of the feed, garbage is skipped', () => {
  const injected = line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'rules' }] });
  assert.deepEqual(parseRolloutLine(injected)?.events, []);
  assert.equal(parseRolloutLine('{"type":'), undefined);
});

test('status from liveness, turn markers and quiet time', () => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  const at = (lastEventAt: string, turnOpen?: boolean) => codexStatus({ alive: true, turnOpen, lastEventAt, now });
  assert.equal(codexStatus({ alive: false, turnOpen: true }), 'finished');
  assert.equal(at('2026-12-07T11:59:00Z', true), 'running');
  assert.equal(at('2026-12-07T11:00:00Z', true), 'idle');
  assert.equal(at('2026-12-07T11:59:00Z', false), 'waiting');
  assert.equal(at('2026-12-07T11:00:00Z', false), 'idle');
  assert.equal(at('2026-12-07T11:59:00Z'), 'unknown');
});

async function until(fn: () => unknown, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('follows a rollout file, including one created after start', { timeout: 30_000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-codex-'));
  const paths = agentPaths({ platform: process.platform, home: root, env: {} }).codex;
  const day = path.join(paths.sessions, '2026', '12', '07');
  await fs.mkdir(day, { recursive: true });

  const old = path.join(day, 'rollout-old.jsonl');
  await fs.writeFile(old, line('session_meta', { id: 'old' }));
  const longAgo = new Date(Date.now() - 48 * 3600_000);
  await fs.utimes(old, longAgo, longAgo);

  const store = new Store();
  const adapter = new CodexAdapter(store, new ProcessScanner(60_000), paths);
  adapter.start();

  try {
    const file = path.join(day, 'rollout-new.jsonl');
    await fs.writeFile(
      file,
      line('session_meta', { id: 'abc', cwd: path.join(root, 'shop-api'), originator: 'codex-tui' }) +
        line('turn_context', { model: 'gpt-test' }) +
        line('event_msg', { type: 'task_started' }) +
        line('event_msg', { type: 'user_message', message: 'write tests' }),
    );
    await until(() => store.get('codex:abc')?.lastAction === 'write tests');
    const agent = store.get('codex:abc')!;
    assert.equal(agent.status, 'running');
    assert.equal(agent.project, 'shop-api');
    assert.equal(agent.model, 'gpt-test');
    assert.equal(agent.title, 'write tests');
    assert.equal(store.list().length, 1, 'old sessions are not listed');

    await fs.appendFile(
      file,
      line('event_msg', {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 20 },
          last_token_usage: { input_tokens: 300 },
        },
      }) + line('event_msg', { type: 'task_complete' }),
    );
    await until(() => store.get('codex:abc')?.status === 'waiting');
    assert.deepEqual(store.get('codex:abc')?.tokens, { input: 100, output: 20, cacheRead: 400, cacheWrite: 0 });
    assert.equal(store.get('codex:abc')?.contextTokens, 300);
    assert.equal(store.eventsFor('codex:abc').at(-1)?.kind, 'finished');

    await fs.writeFile(paths.index, JSON.stringify({ id: 'abc', thread_name: 'Rounding tests' }) + '\n');
    await until(() => store.get('codex:abc')?.title === 'Rounding tests');
  } finally {
    await adapter.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('reads messages from newer Codex, which records them as finished items', async () => {
  const { parseRolloutLine } = await import('../src/adapters/codex-parse.ts');
  const item = (type: string, text: string) =>
    parseRolloutLine(JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type, content: [{ type: 'text', text }] } } }));
  assert.deepEqual(item('UserMessage', 'write tests')!.events, [{ kind: 'user', summary: 'write tests', human: true }]);
  assert.equal(item('UserMessage', 'write tests')!.prompt, 'write tests');
  assert.deepEqual(item('AgentMessage', 'done')!.events, [{ kind: 'assistant', summary: 'done' }]);
  assert.deepEqual(item('McpToolCall', 'x')!.events, []);
});
