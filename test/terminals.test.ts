// Real pseudo-terminals running a stand-in agent, so CI checks them on every platform.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { Terminals, type Terminal } from '../src/core/terminals.ts';
import { emptyTokens, type Agent } from '../src/core/types.ts';
import { findOnWindows, type Pty } from '../src/platform/pty.ts';
import { startServer, type RunningServer } from '../src/server.ts';

const FAKE_AGENT = `
process.stdin.setRawMode(true);
let line = '';
process.stdin.on('data', (d) => {
  for (const c of d.toString()) {
    if (c === '\\r') { process.stdout.write('got<' + line + '>\\r\\n'); line = ''; }
    else if (c === '\\x1b') process.stdout.write('escaped\\r\\n');
    else line += c;
  }
});
process.stdout.write('ready\\r\\n');
`;

let dir: string;
let script: string;
before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-term-'));
  script = path.join(dir, 'agent.cjs');
  await fs.writeFile(script, FAKE_AGENT);
});
after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));

async function until(fn: () => unknown, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const shows = (t: Terminal, text: string) => until(() => t.buffer.includes(text), `"${text}" in ${JSON.stringify(t.buffer)}`);

test('sends a message, interrupts and stops a real terminal', { timeout: 60_000 }, async () => {
  const store = new Store();
  const terminals = new Terminals(store);
  const t = terminals.start({ command: process.execPath, args: [script], cwd: dir });
  try {
    const row = store.get(`term:${t.id}`);
    assert.equal(row?.terminalId, t.id);
    await shows(t, 'ready');
    // Control characters in a message must not reach the program as key presses.
    await t.send('run the\x1b tests\x03');
    await shows(t, 'got<run the tests>');
    t.interrupt();
    await shows(t, 'escaped');
    t.stop();
    await until(() => t.exited, 'exit');
    assert.equal(store.get(`term:${t.id}`)?.status, 'finished');
  } finally {
    t.stop();
  }
});

test('refuses a folder that does not exist', () => {
  const terminals = new Terminals(new Store());
  assert.throws(() => terminals.start({ command: 'claude', cwd: path.join(dir, 'nope') }), /not a folder/);
  assert.throws(() => terminals.start({ command: 'claude', cwd: 'relative' }), /not a folder/);
});

const fakePty = (pid: number): Pty & { exit(code: number): void } => {
  let onExit: (code: number) => void = () => {};
  return {
    pid,
    write() {},
    resize() {},
    kill() {},
    onData() {},
    onExit: (fn) => (onExit = fn),
    exit: (code) => onExit(code),
  };
};

const session = (id: string, pid: number, extra: Partial<Agent> = {}): Agent => ({
  id,
  source: 'claude',
  status: 'waiting',
  pid,
  tokens: emptyTokens(),
  ...extra,
});

test('replaces the placeholder with the session its tool writes, including after /clear', () => {
  const store = new Store();
  const pty = fakePty(100);
  const terminals = new Terminals(store, () => pty);
  const t = terminals.start({ command: 'claude', cwd: dir, role: 'reviewer' });
  // 100 is ours; 300 is a claude that our claude started from its shell.
  const tree = { agents: new Map(), parents: new Map([[300, 200], [200, 100]]) };

  store.upsert(session('claude:child', 300));
  store.upsert(session('claude:ours', 100));
  terminals.adopt(tree);
  assert.equal(t.agentId, 'claude:ours');
  assert.equal(store.get(`term:${t.id}`), undefined);
  assert.equal(store.get('claude:ours')?.terminalId, t.id);
  assert.equal(store.get('claude:ours')?.role, 'reviewer');
  assert.equal(store.get('claude:child')?.terminalId, undefined);

  // The adapter keeps updating the agent; what we know about it must stay.
  store.upsert(session('claude:ours', 100, { title: 'later' }));
  assert.equal(store.get('claude:ours')?.terminalId, t.id);

  store.remove('claude:ours');
  store.upsert(session('claude:fresh', 100));
  terminals.adopt(tree);
  assert.equal(store.get('claude:fresh')?.terminalId, t.id);

  pty.exit(0);
  assert.equal(store.get('claude:fresh')?.terminalExited, true);
});

test('finds programs on Windows the way its shell does', () => {
  const env = { Path: 'C:\\a;C:\\npm', PATHEXT: '.EXE;.CMD' };
  const exists = (p: unknown) => p === 'C:\\npm\\codex.cmd';
  assert.equal(findOnWindows('codex', env, exists), 'C:\\npm\\codex.cmd');
  assert.throws(() => findOnWindows('missing', env, exists), /command not found/);
});

// --- the HTTP side ---

const store = new Store();
const terminals = new Terminals(store, () => fakePty(500));
let server: RunningServer;
const stopped: string[] = [];

before(async () => {
  server = await startServer({
    store,
    terminals,
    port: 0,
    token: 'p'.repeat(64),
    adminToken: 'c'.repeat(64),
    stopExternal: (a) => (a.pid ? (stopped.push(a.id), true) : false),
  });
});
after(() => server.close());

function post(pathname: string, body: unknown, token = 'p'.repeat(64), headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = http.request(
      new URL(pathname, server.url),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }));
      },
    );
    req.on('error', reject);
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}

test('acting needs the token in a header, JSON, and our own origin', async () => {
  const start = { command: 'claude', cwd: dir };
  assert.equal((await post('/api/terminals', start, '')).status, 401);
  assert.equal((await post(`/api/terminals?token=${'p'.repeat(64)}`, start, '')).status, 401);
  assert.equal((await post('/api/terminals', start, undefined, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await post('/api/terminals', start, undefined, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post('/api/terminals', 'x'.repeat(70_000))).status, 413);
  assert.equal(terminals.list().length, 0);
});

test('the page may only start the known agents; the aw command may start anything', async () => {
  assert.equal((await post('/api/terminals', { command: 'rm', cwd: dir })).status, 403);
  assert.equal((await post('/api/terminals', { command: 'claude', args: ['--x'], cwd: dir })).status, 403);
  assert.equal((await post('/api/terminals', { command: 'claude', cwd: dir })).status, 201);
  const any = await post('/api/terminals', { command: 'my-agent', args: ['-v'], cwd: dir }, 'c'.repeat(64));
  assert.equal(any.status, 201);
});

test('holds messages back while there is no session or the agent is asking something', async () => {
  const [claude] = terminals.list();
  const message = (id: string) => post(`/api/agents/${encodeURIComponent(id)}/message`, { text: 'hi' });

  assert.match((await message(`term:${claude!.id}`)).body.error, /no session yet/);
  store.upsert(session('claude:q', 0, { terminalId: claude!.id, blocked: 'permission prompt' }));
  assert.match((await message('claude:q')).body.error, /asking a question/);
  store.upsert(session('claude:q', 0, { terminalId: claude!.id }));
  assert.equal((await message('claude:q')).status, 200);

  store.upsert(session('claude:elsewhere', 42));
  assert.equal((await message('claude:elsewhere')).status, 409);
  assert.equal((await post('/api/agents/claude%3Aelsewhere/stop', {})).status, 200);
  assert.deepEqual(stopped, ['claude:elsewhere']);
});
