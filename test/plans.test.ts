import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import { readGoals } from '../src/adapters/codex-goals.ts';
import { parseRolloutLine } from '../src/adapters/codex-parse.ts';
import { Store } from '../src/core/store.ts';
import { agentPaths } from '../src/platform/paths.ts';
import { ProcessScanner } from '../src/platform/processes.ts';
import { startServer } from '../src/server.ts';
// @ts-ignore: the page's script is plain JavaScript with no type declarations.
import { agentsToAnnounce } from '../web/notify.js';

test('reads Codex goals, and copes with a missing or broken database', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-goals-'));
  const file = path.join(dir, 'goals_1.sqlite');
  assert.equal(readGoals(file)?.size, 0);

  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE thread_goals (thread_id TEXT, objective TEXT, status TEXT);
    INSERT INTO thread_goals VALUES ('a', 'Ship it', 'active'), ('b', 'Tidy up', 'usage_limited');`);
  db.close();
  assert.deepEqual([...readGoals(file)!], [['a', 'Ship it'], ['b', 'Tidy up (usage limited)']]);

  await fs.writeFile(file, 'not a database');
  assert.equal(readGoals(file), undefined);
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

test("turns Codex's update_plan into a checklist", () => {
  const args = { plan: [{ step: 'Read', status: 'completed' }, { step: 'Fix', status: 'in_progress' }, { step: 'Test', status: 'pending' }] };
  const parsed = parseRolloutLine(
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'update_plan', arguments: JSON.stringify(args) } }),
  );
  assert.equal(parsed?.plan, '- [x] Read\n- [~] Fix\n- [ ] Test');
});

test('serves a Claude plan from the plans folder, and nothing from anywhere else', { timeout: 30_000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-plan-'));
  const paths = agentPaths({ platform: process.platform, home: root, env: {} }).claude;
  const sessionId = 'plan-session';
  await fs.mkdir(paths.sessions, { recursive: true });
  await fs.mkdir(path.join(paths.projects, 'p'), { recursive: true });
  await fs.mkdir(paths.plans, { recursive: true });
  const planFile = path.join(paths.plans, 'my-plan.md');
  const secret = path.join(root, 'secret.md');
  await fs.writeFile(planFile, '# Newer than the transcript');
  await fs.writeFile(secret, 'private');

  const call = (name: string, input: object) =>
    JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', name, input }] } }) + '\n';
  const transcript = path.join(paths.projects, 'p', `${sessionId}.jsonl`);
  await fs.writeFile(
    transcript,
    call('ExitPlanMode', { plan: '# Old text', planFilePath: planFile }) +
      // Neither a write elsewhere nor a forged plan path may replace it.
      call('Write', { file_path: secret, content: 'x' }) +
      call('ExitPlanMode', { planFilePath: path.join(paths.plans, '..', '..', 'secret.md'), plan: 'x' }),
  );
  await fs.writeFile(
    path.join(paths.sessions, `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId, status: 'idle' }),
  );

  const store = new Store();
  const adapter = new ClaudeAdapter(store, new ProcessScanner(60_000), paths);
  adapter.start();
  const server = await startServer({ store, port: 0, token: 't' });
  const get = (p: string) =>
    new Promise<{ status: number; body: any }>((resolve) => {
      http.get(new URL(p, server.url), { headers: { Authorization: 'Bearer t' } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
      });
    });
  try {
    for (let i = 0; i < 200 && !store.get(`claude:${sessionId}`)?.hasPlan; i++) await new Promise((r) => setTimeout(r, 50));
    const plan = await get(`/api/agents/${encodeURIComponent(`claude:${sessionId}`)}/plan`);
    assert.equal(plan.body.text, '# Newer than the transcript');
    assert.equal((await get('/api/agents/nobody/plan')).status, 404);
  } finally {
    await adapter.stop();
    await server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('notifies only for what needs you', () => {
  const a = (status: string, extra: object = {}) => ({ id: 'claude:x', status, ...extra });
  assert.equal(agentsToAnnounce(a('running'), a('waiting')).length, 1);
  assert.equal(agentsToAnnounce(a('running'), a('waiting', { blocked: 'q' })).length, 1);
  assert.deepEqual(agentsToAnnounce(undefined, a('waiting')), []);
  assert.deepEqual(agentsToAnnounce(a('idle'), a('waiting')), []);
  assert.deepEqual(agentsToAnnounce(a('running'), a('running')), []);
  assert.deepEqual(agentsToAnnounce(a('running'), { id: 'claude:x:agent-1', status: 'waiting' }), []);
});
