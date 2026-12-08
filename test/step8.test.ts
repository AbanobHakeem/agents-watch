import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Approvals } from '../src/core/approvals.ts';
import { roleNotes } from '../src/core/briefing.ts';
import { Bus } from '../src/core/bus.ts';
import { agentNode, Company, roleNode } from '../src/core/company.ts';
import { label } from '../src/core/company-calls.ts';
import { companyCall } from '../src/core/company-service.ts';
import { Digests, digestLines, turnRecord } from '../src/core/digests.ts';
import { Hiring, type HireKind } from '../src/core/hiring.ts';
import { Memory } from '../src/core/memory.ts';
import { Store } from '../src/core/store.ts';
import { emptyTokens, type Agent, type AgentEvent } from '../src/core/types.ts';
import { Terminals } from '../src/core/terminals.ts';
import { companyArgs } from '../src/platform/company-mcp.ts';
import { claudeArgs } from '../src/platform/summarize.ts';
import { startServer } from '../src/server.ts';

const BOSS = 'claude:boss';
const DEV = 'claude:dev';

function folder(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-8-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const agent = (id: string, extra: Partial<Agent> = {}): Agent => ({ id, source: 'claude', status: 'waiting', tokens: emptyTokens(), ...extra });

function setUp(t: TestContext) {
  const cwd = folder(t);
  const store = new Store();
  store.upsert(agent(BOSS, { cwd, repo: cwd }));
  store.upsert(agent(DEV, { cwd, repo: cwd }));
  const company = new Company(store);
  company.takeRole(BOSS, 'Manager');
  const approvals = new Approvals();
  const bus = new Bus(store, company, { approvals, label: (node) => label(node, store, company) });
  const memory = new Memory();
  t.after(() => memory.close());
  const started: Array<{ kind: HireKind; cwd: string; title: string }> = [];
  let running = true;
  let clock = Date.now();
  const hiring = new Hiring({
    company,
    store,
    bus,
    approvals,
    now: () => clock,
    start: async (kind, where, title) => {
      if (kind === 'codex') throw new Error('codex is not installed');
      started.push({ kind, cwd: where, title });
      return { running: () => running };
    },
  });
  const call = (name: string, args: Record<string, unknown>, who = BOSS) => companyCall(name, args, who, { store, company, bus, memory, approvals, hiring });
  const allow = () => company.setMayHire('manager', true);
  return { cwd, store, company, approvals, bus, memory, started, call, allow, stopAll: () => (running = false), later: (ms: number) => (clock += ms) };
}

test('only a role you allowed may hire, and the new role reports to it', async (t) => {
  const s = setUp(t);
  assert.match((await s.call('hire', { role: 'Tester', with: 'claude' })).text, /not allowed you to hire/);
  assert.equal(s.allow(), true);
  const done = await s.call('hire', { role: 'Tester', with: 'claude', charter: 'Test the API.' });
  assert.equal(done.isError, undefined, done.text);
  assert.deepEqual(s.started, [{ kind: 'claude', cwd: s.cwd, title: 'Tester' }], 'in the manager\'s own folder');
  const role = s.company.roleByTitle('Tester')!;
  assert.equal(s.company.managerOf(roleNode(role.id)), roleNode('manager'));
  assert.equal(role.charter, 'Written by the Manager, who hired for this role: Test the API.');
  assert.equal(role.mayHire, undefined, 'a hired agent cannot hire');
  assert.match((await s.call('hire', { role: 'Tester', with: 'claude' })).text, /already being hired/);
});

test('hiring is limited, leaves nothing behind when it fails, and cannot move other roles', async (t) => {
  const s = setUp(t);
  s.allow();
  assert.match((await s.call('hire', { role: 'A', with: 'codex' })).text, /codex is not installed/);
  assert.equal(s.company.roleByTitle('A'), undefined);
  s.company.createRole('Elsewhere');
  assert.match((await s.call('hire', { role: 'Elsewhere', with: 'claude' })).text, /does not report to you/);
  assert.match((await s.call('hire', { role: 'X', with: 'bash' })).text, /must be one of/);
  for (const role of ['One', 'Two', 'Three']) await s.call('hire', { role, with: 'claude' });
  assert.match((await s.call('hire', { role: 'Four', with: 'claude' })).text, /still running/);
  s.stopAll();
  for (const role of ['Four', 'Five', 'Six']) await s.call('hire', { role, with: 'claude' });
  assert.match((await s.call('hire', { role: 'Seven', with: 'claude' })).text, /within the hour/);
  s.later(61 * 60_000);
  assert.equal((await s.call('hire', { role: 'Seven', with: 'claude' })).isError, undefined);
});

test('while acting on a colleague, hiring waits for you', async (t) => {
  const s = setUp(t);
  s.allow();
  s.bus.send(DEV, 'tell', roleNode('manager'), 'hire a tester');
  s.bus.readInbox(BOSS);
  assert.match((await s.call('hire', { role: 'Tester', with: 'claude' })).text, /Not hired yet/);
  assert.equal(s.started.length, 0);
  s.approvals.decide(s.approvals.list()[0]!.id, 'allow');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.started.length, 1);

  // Allowed after things have changed: nothing is started, and nothing breaks.
  await s.call('hire', { role: 'Writer', with: 'claude' });
  s.company.setMayHire('manager', false);
  s.approvals.decide(s.approvals.list()[0]!.id, 'allow');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.started.length, 1);
});

test('the permission to hire does not pass to whoever takes the role next', (t) => {
  const s = setUp(t);
  s.allow();
  s.company.takeRole(DEV, 'Manager', undefined, { takeOver: true });
  assert.equal(s.company.role('manager')!.mayHire, undefined);
  s.company.leaveRole(DEV);
  assert.equal(s.company.setMayHire('manager', true), false, 'nobody holds it');
});

const event = (kind: AgentEvent['kind'], summary: string, at = Date.now() + 1000, agentId = DEV): AgentEvent => ({
  agentId,
  kind,
  summary,
  time: new Date(at).toISOString(),
});

function digesting(t: TestContext, answer: () => string | Promise<string> = () => '- Added the currency field.\n- The app still needs it.') {
  const s = setUp(t);
  const asked: Array<{ by: string; prompt: string }> = [];
  const file = path.join(folder(t), 'digests.json');
  const options = {
    store: s.store,
    memory: s.memory,
    file,
    settleMs: 1,
    who: () => 'Developer, claude',
    summarize: async (by: string, prompt: string) => {
      asked.push({ by, prompt });
      return answer();
    },
  };
  const digests = new Digests(options);
  t.after(() => digests.stop());
  const turn = async () => {
    s.store.update(DEV, { status: 'running' });
    s.store.addEvent(event('tool_call', 'Edit invoices.php'));
    s.store.addEvent(event('assistant', 'Done: currency field added.'));
    s.store.update(DEV, { status: 'waiting' });
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  return { ...s, digests, asked, turn, options };
}

test('writes nothing until you choose a model, then logs a finished turn that others can find', async (t) => {
  const s = digesting(t);
  await s.turn();
  assert.equal(s.asked.length, 0);

  s.digests.setBy('claude');
  assert.equal(new Digests({ ...s.options, store: new Store() }).by, 'claude', 'your choice is kept');
  await s.turn();
  assert.equal(s.asked.length, 1);
  assert.match(s.asked[0]!.prompt, /agent did: Edit invoices\.php/);
  assert.equal(s.memory.workLog()[0]!.text, 'Added the currency field.\nThe app still needs it.');
  assert.deepEqual(s.memory.essentials(s.cwd), [], 'not among what agents are told as they start');

  assert.match((await s.call('recall', { query: 'currency field' })).text, /From the work log[\s\S]*Developer, claude/);
  assert.doesNotMatch((await s.call('recall', { query: 'currency field', scope: 'company' })).text, /work log/);
  s.company.takeRole(DEV, 'Developer');
  s.company.takeRole(BOSS, 'Developer', undefined, { takeOver: true });
  assert.match(roleNotes(s.company.roleByTitle('Developer')!, s.store.get(BOSS)!, s.memory, s.company), /from the work log:[\s\S]*currency/);

  await s.turn();
  assert.equal(s.asked.length, 1, 'not again so soon for the same agent');
});

test('leaves out lines with keys, says when the model fails, and skips empty answers', async (t) => {
  let say = () => 'The key is sk-abcdefghijklmnopqrstuvwxyz\nDeployed it.';
  const s = digesting(t, () => say());
  s.digests.setBy('claude');
  await s.turn();
  assert.equal(s.memory.workLog()[0]!.text, 'Deployed it.');

  say = () => {
    throw new Error('no credit');
  };
  const again = new Digests({ ...s.options, now: () => Date.now() - 1000 });
  again.setBy('claude');
  s.store.addEvent(event('assistant', 'x', Date.now() + 5000));
  await again.write(DEV);
  assert.equal(again.problem, 'no credit');
  assert.deepEqual(digestLines('NOTHING.'), []);
  assert.equal(digestLines('1. a\n2) b\n* c\n- d').join(), 'a,b,c');
  assert.equal(turnRecord([event('thinking', 'hm'), event('user', 'do it')]), 'asked: do it');
  assert.deepEqual(claudeArgs('linux').slice(-2), ['--tools', '']);
});

test('only the page chooses who writes the log, or lets a role hire', async (t) => {
  const s = digesting(t);
  const server = await startServer({ store: s.store, port: 0, company: s.company, memory: s.memory, digests: s.digests });
  t.after(() => server.close());
  const post = async (pathname: string, body: object, token = server.token) =>
    (await fetch(new URL(pathname, server.url), { method: 'POST', body: JSON.stringify(body), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } })).status;

  assert.equal(await post('/api/memory/digests', { by: 'claude' }, server.adminToken), 403);
  assert.equal(await post('/api/memory/digests', { by: 'gpt' }), 400);
  assert.equal(await post('/api/memory/digests', { by: 'ollama:none' }), 400);
  assert.equal(await post('/api/memory/digests', { by: 'claude' }), 200);
  assert.equal(s.digests.by, 'claude');

  assert.equal(await post('/api/company/roles/manager/hiring', { on: true }, server.adminToken), 403);
  assert.equal(await post('/api/company/roles/manager/hiring', { on: true }), 200);
  assert.equal(s.company.role('manager')!.mayHire, true);

  s.memory.log({ agent: DEV, who: 'x', text: 'one' });
  assert.equal(await post(`/api/memory/log/${s.memory.workLog()[0]!.id}/delete`, {}), 200);
  assert.equal(await post('/api/memory/log/clear', {}), 200);
});

test('an agent started for a role is given the company tools on its command line', async (t) => {
  const dir = folder(t);
  const claude = companyArgs('claude', dir, 'linux');
  assert.deepEqual(claude, [`--mcp-config=${path.join(dir, 'mcp.json')}`]);
  const config = JSON.parse(fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8'));
  assert.match(config.mcpServers.agentwatch.args[0], /mcp\.ts$/);
  const codex = companyArgs('codex', dir, 'linux');
  assert.equal(codex.length, 4);
  assert.match(codex[3]!, /^mcp_servers\.agentwatch\.args=\[".*mcp\.ts"\]$/);
  assert.deepEqual(companyArgs('codex', dir, 'win32'), []);
  assert.deepEqual(companyArgs('bash', dir, 'linux'), []);

  const spawned: string[][] = [];
  const terminals = new Terminals(new Store(), (options: { args?: string[] }) => {
    spawned.push(options.args ?? []);
    return { pid: 1, onData: () => {}, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {} } as any;
  });
  t.after(() => terminals.stopAll());
  terminals.companyArgs = () => ['--with-company'];
  terminals.start({ command: 'claude', cwd: dir });
  terminals.start({ command: 'claude', cwd: dir, args: ['hello'], position: { title: 'Tester' } });
  terminals.start({ command: 'claude', cwd: dir, company: true });
  assert.deepEqual(spawned, [[], ['--with-company', 'hello'], ['--with-company']]);
});
