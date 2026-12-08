import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { isClosedThread } from '../src/adapters/codex.ts';
import { Bus } from '../src/core/bus.ts';
import { matchCodexProcesses } from '../src/core/hierarchy.ts';
import { agentNode, Company, roleNode } from '../src/core/company.ts';
import { label } from '../src/core/company-calls.ts';
import { Store } from '../src/core/store.ts';
import { Terminals } from '../src/core/terminals.ts';
import { emptyTokens, type Agent } from '../src/core/types.ts';
import { canBeWoken } from '../src/platform/company-mcp.ts';
import type { Pty } from '../src/platform/pty.ts';
import { HIRE_PROMPT, startServer, type RunningServer } from '../src/server.ts';

const agent = (id: string, extra: Partial<Agent> = {}): Agent => ({ id, source: 'claude', status: 'waiting', tokens: emptyTokens(), ...extra });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-hire-'));
const PAGE = 'p'.repeat(64);
const ADMIN = 'c'.repeat(64);

const fakePty: Pty = { pid: 700, write() {}, resize() {}, kill() {}, onData() {}, onExit() {} };
const started: string[][] = [];
const store = new Store();
const company = new Company(store);
const terminals = new Terminals(store, (o) => (started.push(o.args), fakePty));
let server: RunningServer;
before(async () => {
  server = await startServer({ store, terminals, company, port: 0, token: PAGE, adminToken: ADMIN });
});
after(() => server.close());

function post(pathname: string, body: unknown, token = PAGE) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    const req = http.request(new URL(pathname, server.url), { method: 'POST', headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('a hired agent gets its role when its session turns up, and no role text on its command line', async () => {
  const hire = { command: 'claude', cwd: dir, position: { title: 'CTO', charter: '$(rm -rf) owns the API' } };
  assert.equal((await post('/api/terminals', hire, ADMIN)).status, 403, 'agents cannot hire');
  assert.equal(started.length, 0);
  assert.equal((await post('/api/terminals', hire)).status, 201);
  assert.deepEqual(started, [[HIRE_PROMPT]]);
  assert.equal(company.roleByTitle('CTO'), undefined, 'there is nobody to give it to yet');

  // Even if an old holder looks alive again by now, the one you hired gets the role.
  store.upsert(agent('claude:old'));
  company.takeRole('claude:old', 'CTO');
  store.upsert(agent('claude:new', { pid: 700 }));
  terminals.adopt({ agents: new Map(), parents: new Map() });
  assert.equal(company.roleOf('claude:new')?.title, 'CTO');
  assert.equal(company.roleOf('claude:new')?.charter, '$(rm -rf) owns the API');

  // Told to be something else, it is not put back.
  company.takeRole('claude:new', 'Reviewer');
  terminals.adopt({ agents: new Map(), parents: new Map() });
  assert.equal(company.roleOf('claude:new')?.title, 'Reviewer');
});

test('nobody is hired over an agent that is still working in the role', async () => {
  const again = { command: 'codex', cwd: dir, position: { title: 'Reviewer' } };
  assert.match((await post('/api/terminals', again)).body.error, /still working/);
  assert.equal((await post('/api/terminals', { command: 'claude', cwd: dir, position: { title: '  ' } })).status, 400);
});

test('Ask… speaks as you, so only the page may use it', async () => {
  const ask = { to: 'role:reviewer', question: 'ok?' };
  assert.equal((await post('/api/agents/claude%3Anew/ask', ask, ADMIN)).status, 403);
  assert.equal((await post('/api/agents/claude%3Anew/ask', ask)).status, 404, 'this service has no messages');
});

test('only you can let a message wake a role', async () => {
  assert.equal((await post('/api/company/roles/reviewer/resume', { on: true }, ADMIN)).status, 403);
  assert.equal((await post('/api/company/roles/reviewer/resume', { on: true })).status, 200);
  assert.equal(company.role('reviewer')?.autoResume, true);
  assert.equal((await post('/api/company/roles/nope/resume', { on: true })).status, 404);
});

test('a message to an empty role reopens its last holder once, only if you allowed it', async () => {
  const store = new Store();
  store.upsert(agent('claude:boss'));
  store.upsert(agent('claude:cto'));
  const file = path.join(dir, 'company.json');
  const company = new Company(store, file);
  company.takeRole('claude:cto', 'CTO');
  const resumed: string[] = [];
  let now = Date.parse('2026-12-08T10:00:00Z');
  const bus = new Bus(store, company, { label: (n) => label(n, store, company), resume: (id) => void resumed.push(id), now: () => now });
  store.upsert(agent('claude:cto', { status: 'finished' }));

  bus.send('claude:boss', 'tell', roleNode('cto'), 'one');
  await bus.deliver();
  assert.deepEqual(resumed, []);

  company.setAutoResume('cto', true);
  assert.equal(new Company(store, file).role('cto')?.autoResume, true);
  await bus.deliver();
  await bus.deliver();
  assert.deepEqual(resumed, ['claude:cto']);
  assert.equal(bus.isResuming(roleNode('cto')), true, 'so a question waits for its answer');
  now += 11 * 60_000;
  assert.equal(bus.isResuming(roleNode('cto')), false);
  await bus.deliver();
  assert.equal(resumed.length, 2, 'tried again later while the message still waits');

  // Stopped in a terminal of ours, it is gone even while its tool still lists the session.
  store.upsert(agent('claude:cto', { terminalId: 't1', terminalExited: true }));
  assert.equal(company.heldNow(company.role('cto')!), false);
  assert.equal(bus.recipientOf(roleNode('cto')), undefined);
  now += 11 * 60_000;
  await bus.deliver();
  assert.equal(resumed.length, 3);
  store.upsert(agent('claude:cto', { status: 'finished', terminalId: undefined }));

  // A message to one agent, not a role, wakes nobody.
  bus.readInbox('claude:cto');
  store.upsert(agent('claude:solo', { status: 'finished' }));
  bus.send('claude:boss', 'tell', agentNode('claude:solo'), 'two');
  now += 11 * 60_000;
  await bus.deliver();
  assert.equal(resumed.filter((id) => id === 'claude:solo').length, 0);
});

test('a Codex session without its lock is closed, where Codex keeps locks', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-codex-'));
  const meta = { id: 'abc', cliVersion: '0.174.0' };
  assert.equal(isClosedThread(root, meta), false, 'no locks kept here');
  fs.mkdirSync(path.join(root, 'thread-writer-locks'));
  assert.equal(isClosedThread(root, meta), true);
  assert.equal(isClosedThread(root, { ...meta, cliVersion: '0.160.0' }), false);
  assert.equal(isClosedThread(root, { ...meta, cliVersion: undefined }), false);
  assert.equal(isClosedThread(root, { ...meta, parentId: 'x' }), false);
  fs.writeFileSync(path.join(root, 'thread-writer-locks', 'abc.lock'), '');
  assert.equal(isClosedThread(root, meta), false);
});

test('matches a new Codex session even when Codex starts helpers beside it', () => {
  const started = '2026-12-08 10:00:00';
  const startedAt = new Date(Date.parse('2026-12-08T10:00:01')).toISOString();
  const proc = (pid: number) => [pid, { pid, parentPid: 0, name: 'codex', command: 'codex', path: '', started }] as const;
  const threads = [agent('codex:new', { source: 'codex', startedAt }), agent('codex:closed', { source: 'codex', startedAt, status: 'finished' })];
  const agents = new Map([proc(10), proc(11), proc(12)]);
  const family = matchCodexProcesses(threads, { agents, parents: new Map([[11, 10], [12, 10]]) });
  assert.deepEqual([...family], [[10, 'codex:new']]);
  // Two unrelated ones started together could be either, so neither is guessed.
  assert.equal(matchCodexProcesses(threads, { agents, parents: new Map([[11, 10]]) }).size, 0);
});

test('adds the waking hooks only to a Claude Code known to run them in the background', () => {
  assert.equal(canBeWoken('2.1.339 (Claude Code)'), true);
  assert.equal(canBeWoken('2.2.0'), true);
  assert.equal(canBeWoken('3.0.1'), true);
  assert.equal(canBeWoken('2.1.338 (Claude Code)'), false);
  assert.equal(canBeWoken('1.9.999'), false);
  assert.equal(canBeWoken(''), false);
});
