import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentNode, Company, roleNode } from '../src/core/company.ts';
import { callTool, identifyCaller, resolve, shortId } from '../src/core/company-calls.ts';
import { Store } from '../src/core/store.ts';
import { emptyTokens, type Agent } from '../src/core/types.ts';
import { startServer } from '../src/server.ts';

const A = 'claude:aaaaaaaa-0000-4000-8000-000000000001';
const B = 'codex:bbbbbbbb-0000-4000-8000-000000000002';
const C = 'claude:cccccccc-0000-4000-8000-000000000003';

const agent = (id: string, extra: Partial<Agent> = {}): Agent => ({
  id,
  source: id.startsWith('codex') ? 'codex' : 'claude',
  status: 'running',
  tokens: emptyTokens(),
  ...extra,
});

function setUp() {
  const store = new Store();
  store.upsert(agent(A, { project: 'agents-watch', pid: 100 }));
  store.upsert(agent(B, { title: 'invoice api', project: 'shop-api' }));
  store.upsert(agent(C, { project: 'ops' }));
  store.setName(A, 'planner');
  store.setName(C, 'ops');
  return { store, company: new Company(store) };
}

const call = (name: string, args: Record<string, unknown>, caller: string, s: ReturnType<typeof setUp>) =>
  callTool(name, args, caller, s.store, s.company);

test('taking a role creates it, and the agent becomes that role in the chart', () => {
  const { store, company } = setUp();
  const role = company.takeRole(B, ' CTO ', 'Owns the API contracts');
  assert.equal(role.title, 'CTO');
  assert.equal(company.nodeOf(B), roleNode(role.id));
  assert.equal(company.roleOf(B)?.charter, 'Owns the API contracts');
  assert.ok(company.heldNow(role));
  store.update(B, { status: 'finished' });
  assert.ok(!company.heldNow(role), 'a finished holder leaves the role vacant');
});

test('reporting lines stay with the role when its holder leaves or hands it over', () => {
  const { company } = setUp();
  company.takeRole(A, 'Manager');
  company.takeRole(B, 'CTO');
  company.setManager(company.nodeOf(B), company.nodeOf(A));
  company.leaveRole(B);
  assert.equal(company.nodeOf(B), agentNode(B));
  assert.equal(company.managerOf(roleNode('cto')), roleNode('manager'), 'the vacant CTO still reports to the Manager');
  company.takeRole(C, 'CTO');
  assert.equal(company.managerOf(company.nodeOf(C)), roleNode('manager'));
});

test('an agent brings its own lines to a new role, unless the role already has a place', () => {
  const { company } = setUp();
  company.setManager(agentNode(B), agentNode(A));
  company.setManager(agentNode(C), agentNode(B));
  company.takeRole(B, 'CTO');
  assert.equal(company.managerOf(roleNode('cto')), agentNode(A));
  assert.equal(company.managerOf(agentNode(C)), roleNode('cto'));
  assert.equal(company.managerOf(agentNode(B)), undefined);
});

test('refuses loops and taking a role someone is still working in', () => {
  const { company } = setUp();
  company.setManager(agentNode(B), agentNode(A));
  assert.throws(() => company.setManager(agentNode(A), agentNode(B)), /loop/);
  assert.throws(() => company.setManager(agentNode(A), agentNode(A)), /themselves/);
  company.takeRole(B, 'CTO');
  assert.throws(() => company.takeRole(C, 'cto'), /held by another agent/);
  company.takeRole(C, 'cto', undefined, { takeOver: true });
  assert.equal(company.roleOf(C)?.title, 'CTO');
  assert.equal(company.roleOf(B), undefined);
});

test('one role at a time: taking another leaves the first vacant', () => {
  const { company } = setUp();
  company.takeRole(A, 'CTO');
  company.takeRole(A, 'COO');
  assert.equal(company.roleOf(A)?.title, 'COO');
  assert.equal(company.roleByTitle('CTO')?.holder, undefined);
  assert.equal(company.roleByTitle('CTO')?.history.at(-1)?.agent, A);
});

test('keeps the chart in a file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-company-'));
  const file = path.join(dir, 'company.json');
  const { store, company } = setUp();
  const saved = new Company(store, file);
  saved.takeRole(A, 'Manager', 'Runs the show');
  saved.takeRole(B, 'CTO');
  saved.setManager(roleNode('cto'), roleNode('manager'));
  const again = new Company(store, file);
  assert.deepEqual(again.snapshot(), saved.snapshot());
  assert.equal(again.roleOf(A)?.charter, 'Runs the show');
  void company;
  fs.rmSync(dir, { recursive: true });
});

test('resolves loose references, and asks when one fits several', () => {
  const s = setUp();
  s.company.takeRole(B, 'CTO');
  assert.equal(resolve('cto', s.store, s.company), roleNode('cto'));
  assert.equal(resolve('Planner', s.store, s.company), agentNode(A));
  assert.equal(resolve('aaaaaaaa', s.store, s.company), agentNode(A));
  assert.equal(resolve('"invoice api"', s.store, s.company), roleNode('cto'));
  assert.equal(shortId(A), 'aaaaaaaa');
  // Two Codex sessions started in the same minute.
  assert.notEqual(
    shortId('codex:01a256cb-0000-7000-8000-0000aaaa1111'),
    shortId('codex:01a256cb-0001-7000-8000-0000bbbb2222'),
  );
  s.store.upsert(agent('claude:aaaabbbb-0000-4000-8000-000000000009'));
  assert.throws(() => resolve('aaaa', s.store, s.company), /more than one/);
  assert.throws(() => resolve('nobody here', s.store, s.company), /colleagues/);
});

test('the tools: take a role, follow someone, see the chart', () => {
  const s = setUp();
  assert.match(call('take_role', { title: 'Manager' }, A, s).text, /You are now Manager/);
  const followed = call('report_to', { who: 'planner' }, B, s);
  assert.ok(!followed.isError, followed.text);
  assert.match(followed.text, /Manager/);
  assert.match(call('whoami', {}, A, s).text, /Reporting to you: bbbbbbbb/);
  call('take_role', { title: 'CTO', charter: 'API owner' }, B, s);
  const list = call('colleagues', {}, C, s).text;
  assert.match(list, /bbbbbbbb · role CTO .* reports to Manager/);
  assert.match(list, /cccccccc .*\(you\)/);
  assert.match(call('report_to', { who: 'none' }, B, s).text, /nobody/);
  assert.equal(s.company.managerOf(roleNode('cto')), undefined);
});

test('hand over passes the role and its place', () => {
  const s = setUp();
  call('take_role', { title: 'Manager' }, A, s);
  call('take_role', { title: 'CTO' }, B, s);
  call('report_to', { who: 'Manager' }, B, s);
  const handed = call('hand_over', { who: 'ops' }, B, s);
  assert.ok(!handed.isError, handed.text);
  assert.equal(s.company.roleOf(C)?.title, 'CTO');
  assert.equal(s.company.managerOf(s.company.nodeOf(C)), roleNode('manager'));
  assert.ok(call('hand_over', { who: 'ops' }, B, s).isError, 'B has nothing left to hand over');
});

test('an unknown caller gets an explanation, not a change', () => {
  const s = setUp();
  const answer = call('take_role', { title: 'CTO' }, undefined as unknown as string, s);
  assert.ok(answer.isError);
  assert.equal(s.company.roleList().length, 0);
});

test('identifies the caller from its process ancestors, terminals included', () => {
  const { store } = setUp();
  // 100 claude (A) -> 101 aw mcp;  200 terminal -> 201 sh -> 202 aw mcp
  const tree = { parents: new Map([[101, 100], [100, 1], [202, 201], [201, 200], [200, 1]]), agents: new Map() };
  assert.equal(identifyCaller(100, tree, store), A);
  assert.equal(identifyCaller(101, tree, store), A);
  store.upsert(agent('term:t1', { source: 'codex' }));
  assert.equal(identifyCaller(201, tree, store, [{ pid: 200, id: 't1', exited: false }]), 'term:t1');
  assert.equal(identifyCaller(201, tree, store, [{ pid: 200, id: 't1', agentId: B, exited: false }]), B);
  assert.equal(identifyCaller(999, tree, store), undefined);
});

test('a Codex call is matched by the thread it names, never guessed from the process', () => {
  const { store } = setUp();
  const tree = { parents: new Map([[101, 100]]), agents: new Map() };
  assert.equal(identifyCaller(101, tree, store, [], B.slice('codex:'.length)), B);
  assert.equal(identifyCaller(101, tree, store, [], 'not-seen-yet'), undefined, 'not the Claude session at that process');
});

test('subagents may look but not change the chart; agents you started with a role are members', () => {
  const s = setUp();
  s.store.upsert(agent('claude:sub', { parentId: A, role: 'Explore' }));
  assert.ok(!call('colleagues', {}, 'claude:sub', s).isError);
  assert.ok(call('take_role', { title: 'CTO' }, 'claude:sub', s).isError);
  s.store.upsert(agent('claude:hired', { parentId: A, role: 'reviewer', terminalId: 't9' }));
  assert.match(call('colleagues', {}, A, s).text, /claude:hired/);
});

test('the first call of a session just starting waits for it to be noticed', async () => {
  const s = setUp();
  let asked = 0;
  const server = await startServer({ store: s.store, port: 0, company: s.company, identify: () => (++asked > 2 ? B : undefined) });
  try {
    const answer = await post(server.url, '/api/company/call', server.adminToken, { pid: 1, thread: 'x', name: 'whoami' });
    assert.match(answer.body.text, /You are bbbbbbbb/);
  } finally {
    await server.close();
  }
});

// fetch() refuses to set Host, and the server checks it, so use http.request.
function post(url: string, pathname: string, token: string, body: unknown): Promise<{ status: number; body: any }> {
  return new Promise((done, fail) => {
    const req = http.request(new URL(pathname, url), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => done({ status: res.statusCode ?? 0, body: JSON.parse(text || '{}') }));
    });
    req.on('error', fail);
    req.end(JSON.stringify(body));
  });
}

test('the page changes the chart; agents only through aw mcp, as themselves', async () => {
  const s = setUp();
  const server = await startServer({ store: s.store, port: 0, company: s.company, identify: (pid) => (pid === 100 ? A : undefined) });
  try {
    const { url, token, adminToken } = server;
    assert.equal((await post(url, '/api/company/call', token, { pid: 100, name: 'whoami' })).status, 403, 'not with the page token');
    const asAgent = await post(url, '/api/company/call', adminToken, { pid: 100, name: 'take_role', arguments: { title: 'Manager' } });
    assert.equal(asAgent.status, 200);
    assert.match(asAgent.body.text, /You are now Manager/);
    assert.equal((await post(url, '/api/company/role', adminToken, { agent: B, title: 'CTO' })).status, 403, 'agents cannot use the page route');

    assert.equal((await post(url, '/api/company/role', token, { agent: B, title: 'CTO' })).status, 200);
    assert.equal((await post(url, '/api/company/manager', token, { node: roleNode('cto'), manager: roleNode('manager') })).status, 200);
    assert.equal(s.company.managerOf(roleNode('cto')), roleNode('manager'));
    const loop = await post(url, '/api/company/manager', token, { node: roleNode('manager'), manager: roleNode('cto') });
    assert.equal(loop.status, 409);
    assert.match(loop.body.error, /loop/);
    assert.equal((await post(url, '/api/company/manager', token, { node: roleNode('cto'), manager: null })).status, 200);
    assert.equal((await post(url, '/api/company/roles/cto/delete', token, {})).status, 200);
    assert.equal(s.company.roleOf(B), undefined);
  } finally {
    await server.close();
  }
});

/** Speaks MCP to `aw mcp` over stdio, as an agent would. */
function mcpSession(env: NodeJS.ProcessEnv) {
  const script = fileURLToPath(new URL('../src/mcp.ts', import.meta.url));
  const child = spawn(process.execPath, [script], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map<number, (m: any) => void>();
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at !== -1; at = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      waiting.get(message.id)?.(message);
    }
  });
  let next = 1;
  return {
    pid: () => child.pid!,
    request: (method: string, params?: unknown) =>
      new Promise<any>((done) => {
        const id = next++;
        waiting.set(id, done);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      }),
    notify: (method: string) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`),
    close: () => new Promise((done) => {
      child.on('exit', done);
      child.stdin.end();
    }),
  };
}

test('aw mcp: handshake, tool list, and calls that reach the service as this agent', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-mcp-'));
  const s = setUp();
  // This test process is the parent of `aw mcp`, so it plays the agent.
  const server = await startServer({ store: s.store, port: 0, company: s.company, identify: (pid) => (pid === process.pid ? A : undefined) });
  fs.writeFileSync(path.join(home, 'service.json'), JSON.stringify({ url: server.url, adminToken: server.adminToken, pid: process.pid }));
  const mcp = mcpSession({ AW_HOME: home });
  try {
    const hello = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(hello.result.protocolVersion, '2025-06-18');
    assert.ok(hello.result.capabilities.tools);
    assert.match(hello.result.instructions, /company/);
    mcp.notify('notifications/initialized');

    const { result } = await mcp.request('tools/list');
    assert.deepEqual(result.tools.map((t: any) => t.name), ['whoami', 'colleagues', 'take_role', 'leave_role', 'report_to', 'hand_over', 'ask', 'tell', 'reply', 'inbox', 'hire', 'remember', 'recall']);

    const took = await mcp.request('tools/call', { name: 'take_role', arguments: { title: 'Manager' } });
    assert.equal(took.result.isError, undefined);
    assert.match(took.result.content[0].text, /You are now Manager/);
    assert.equal(s.company.roleOf(A)?.title, 'Manager');

    assert.equal((await mcp.request('tools/call', { name: 'rm -rf' })).error.code, -32602);
    assert.equal((await mcp.request('resources/list')).error.code, -32601);
    assert.deepEqual((await mcp.request('ping')).result, {});
  } finally {
    await mcp.close();
    await server.close();
    fs.rmSync(home, { recursive: true });
  }
});

test('aw mcp says so when AgentWatch is not running', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-mcp-'));
  const mcp = mcpSession({ AW_HOME: home });
  try {
    const answer = await mcp.request('tools/call', { name: 'whoami', arguments: {} });
    assert.equal(answer.result.isError, true);
    assert.match(answer.result.content[0].text, /not running/);
  } finally {
    await mcp.close();
    fs.rmSync(home, { recursive: true });
  }
});
