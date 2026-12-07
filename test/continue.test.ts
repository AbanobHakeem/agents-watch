import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { Terminals } from '../src/core/terminals.ts';
import { emptyTokens, type Agent } from '../src/core/types.ts';
import type { Pty, PtyOptions } from '../src/platform/pty.ts';
import { resumeCommand, startServer } from '../src/server.ts';

const ID = '0b6f3c1e-1a2b-4c3d-8e9f-001122334455';
const agent = (extra: Partial<Agent>): Agent => ({ id: `claude:${ID}`, source: 'claude', status: 'idle', cwd: os.tmpdir(), tokens: emptyTokens(), ...extra });

test('only whole Claude Code and Codex conversations can be reopened', () => {
  assert.deepEqual(resumeCommand(agent({})), { command: 'claude', args: ['--resume', ID] });
  assert.deepEqual(resumeCommand(agent({ id: `codex:${ID}`, source: 'codex' })), { command: 'codex', args: ['resume', ID] });
  assert.equal(resumeCommand(agent({ id: `claude:${ID}:agent-1` })), undefined, 'not a subagent');
  assert.equal(resumeCommand(agent({ id: `claude:${ID}; rm -rf /` })), undefined);
  assert.equal(resumeCommand(agent({ id: `codex:${ID}` })), undefined, 'the source must match');
});

test('Continue here reopens the conversation in a terminal it can be messaged through', async (t) => {
  const store = new Store();
  const started: PtyOptions[] = [];
  const pty: Pty = { pid: 4242, write() {}, resize() {}, kill() {}, onData() {}, onExit() {} };
  const terminals = new Terminals(store, (o) => (started.push(o), pty));
  store.upsert(agent({}));
  store.upsert(agent({ id: `claude:${ID.replace('0b6f', '1b6f')}`, status: 'running' }));
  const server = await startServer({ store, port: 0, terminals });
  t.after(() => server.close());
  const post = (id: string, body = {}) =>
    fetch(`${server.url}api/agents/${encodeURIComponent(id)}/continue`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  // Its process is not known, so it cannot be closed from here: you close it first.
  const open = await post(`claude:${ID}`);
  assert.equal(open.status, 409);
  assert.equal(((await open.json()) as { stillOpen?: boolean }).stillOpen, true);
  assert.equal(started.length, 0);
  assert.equal((await post(`claude:${ID}`, { closed: true })).status, 201);
  assert.deepEqual(started.map((o) => [o.command, o.args, o.cwd]), [['claude', ['--resume', ID], os.tmpdir()]]);
  const row = store.get(`claude:${ID}`)!;
  assert.ok(row.terminalId, 'the same row now has a terminal');
  assert.ok(!store.list().some((a) => a.id.startsWith('term:')), 'and no placeholder');
  assert.equal((await post(`claude:${ID}`)).status, 409, 'not twice');
  assert.equal((await post(`claude:${ID.replace('0b6f', '1b6f')}`)).status, 409, 'not while it works');
});
