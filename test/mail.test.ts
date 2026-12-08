import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Approvals } from '../src/core/approvals.ts';
import { Bus } from '../src/core/bus.ts';
import { agentNode, Company, roleNode } from '../src/core/company.ts';
import { label } from '../src/core/company-calls.ts';
import { companyCall } from '../src/core/company-service.ts';
import { handleHook, MAIL_NOTICE } from '../src/core/hook-handler.ts';
import { Store } from '../src/core/store.ts';
import { emptyTokens, type Agent } from '../src/core/types.ts';
import { COMPANY_HOOKS, hooksInstalled, setHooks } from '../src/platform/claude-hooks.ts';
import { codexQueue } from '../src/platform/codex-queue.ts';
import { isOneShot } from '../src/platform/processes.ts';

const BOSS = 'claude:boss';
const DEV = 'claude:dev';

const agent = (id: string, extra: Partial<Agent> = {}): Agent => ({ id, source: 'claude', status: 'running', tokens: emptyTokens(), ...extra });

function setUp() {
  const store = new Store();
  store.upsert(agent(BOSS));
  store.upsert(agent(DEV));
  const company = new Company(store);
  company.takeRole(BOSS, 'Manager');
  const bus = new Bus(store, company, { label: (node) => label(node, store, company) });
  const call = (name: string, args: Record<string, unknown>) => companyCall(name, args, BOSS, { store, company, bus });
  const send = (text = 'the secret plan') => bus.send(BOSS, 'tell', agentNode(DEV), text);
  const turnEnds = async (extra: Partial<Agent> = {}) => {
    store.upsert(agent(DEV, { status: 'waiting', ...extra }));
    await bus.deliver();
  };
  return { store, company, bus, call, send, turnEnds };
}

/** What a promise has settled to by now, if anything. */
const soFar = <T>(p: Promise<T>) => Promise.race([p, new Promise<'waiting'>((r) => setImmediate(() => r('waiting')))]);

test('a listening session is told of mail only once its turn is over, and only once', async () => {
  const s = setUp();
  const first = s.bus.listen(DEV);
  s.send();
  assert.equal(await soFar(first), 'waiting', 'still working');
  await s.turnEnds();
  assert.equal(await first, true);

  // The mail was not read: it must not wake the session again and again.
  const second = s.bus.listen(DEV);
  await s.bus.deliver();
  assert.equal(await soFar(second), 'waiting');
  s.send('another');
  assert.equal(await second, true);
  assert.equal(s.bus.readInbox(DEV).length, 2);
});

test('stops listening when replaced, when the session ends, and when the hook goes away', async () => {
  const s = setUp();
  const first = s.bus.listen(DEV);
  const second = s.bus.listen(DEV);
  assert.equal(await first, false);
  await s.turnEnds({ status: 'finished' });
  assert.equal(await second, false);

  const gone = new AbortController();
  const third = s.bus.listen(DEV, gone.signal);
  gone.abort();
  assert.equal(await third, false);
});

test('is not woken while paused, while asking you something, or when it has a terminal of ours', async () => {
  const s = setUp();
  const listening = s.bus.listen(DEV);
  s.bus.setPaused(true);
  s.send();
  await s.turnEnds();
  s.store.upsert(agent(DEV, { status: 'waiting', blocked: 'your answer' }));
  s.bus.setPaused(false);
  await s.bus.deliver();
  s.store.upsert(agent(DEV, { status: 'waiting', terminalId: 'abc' }));
  await s.bus.deliver();
  assert.equal(await soFar(listening), 'waiting');
});

test('a question waits for its answer when asking is what wakes the other', async () => {
  const s = setUp();
  s.store.upsert(agent(DEV, { status: 'idle' }));
  const listening = s.bus.listen(DEV);
  const asking = s.call('ask', { who: DEV, question: 'ready?', wait_seconds: 5 });
  assert.equal(await listening, true);
  const [pending] = s.bus.readInbox(DEV);
  s.bus.reply(DEV, pending!.thread.id, 'ready');
  assert.match((await asking).text, /They answer: ready/);
});

const hook = (s: ReturnType<typeof setUp>, input: object, staysOpen = true) =>
  handleHook(
    { session_id: 'dev', aw_pid: 1, ...input },
    { approvals: new Approvals(), rules: () => [], watching: () => false, bus: s.bus, company: s.company, staysOpen: async () => staysOpen },
    new AbortController().signal,
  );

test('the Stop hook wakes with AgentWatch\'s own words, never the colleague\'s', async () => {
  const s = setUp();
  s.send();
  s.store.upsert(agent(DEV, { status: 'waiting' }));
  assert.deepEqual(await hook(s, { hook_event_name: 'Stop' }), { wake: MAIL_NOTICE });
  assert.ok(!MAIL_NOTICE.includes('secret'));
});

test('the Stop hook leaves one-shot runs and subagents alone', async () => {
  const s = setUp();
  s.send();
  s.store.upsert(agent(DEV, { status: 'waiting' }));
  assert.equal(await hook(s, { hook_event_name: 'Stop' }, false), undefined);
  assert.equal(await hook(s, { hook_event_name: 'Stop', agent_id: 'x' }), undefined);
  assert.equal(isOneShot('claude -p fix it'), true);
  assert.equal(isOneShot('claude --print --model haiku'), true);
  assert.equal(isOneShot('claude -p --input-format stream-json'), false);
  assert.equal(isOneShot('claude --output-format stream-json --input-format stream-json'), false);
  assert.equal(isOneShot('claude --resume abc'), false);
});

test('a session that holds a role is reminded of it as it starts', async () => {
  const s = setUp();
  assert.equal(await hook(s, { hook_event_name: 'SessionStart' }), undefined);
  s.company.takeRole(DEV, 'CTO', 'Owns the API.');
  s.company.setManager(roleNode('cto'), roleNode('manager'));
  const reply = (await hook(s, { hook_event_name: 'SessionStart' })) as any;
  assert.match(reply.hookSpecificOutput.additionalContext, /"CTO"[\s\S]*Owns the API\.[\s\S]*report to the Manager/);
});

test('company hooks are added and removed beside the approval hooks and your own', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aw-')), 'settings.json');
  const mine = { hooks: [{ type: 'command', command: 'mine' }] };
  fs.writeFileSync(file, JSON.stringify({ hooks: { Stop: [mine] } }));
  setHooks(true, file);
  setHooks(true, file, COMPANY_HOOKS);
  setHooks(true, file, COMPANY_HOOKS);
  const { hooks } = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(hooks.Stop.length, 2);
  assert.equal(hooks.Stop[1].hooks[0].asyncRewake, true);
  setHooks(false, file, COMPANY_HOOKS);
  assert.equal(hooksInstalled(file), true);
  assert.equal(hooksInstalled(file, COMPANY_HOOKS), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).hooks.Stop, [mine]);
});

const CODEX = 'codex:01a256e6-a370-7623-aae0-1015bda5b740';

function codexSetUp(send: (text: string) => Promise<void>) {
  const store = new Store();
  store.upsert(agent(BOSS));
  store.upsert(agent(CODEX, { source: 'codex' }));
  const company = new Company(store);
  const bus = new Bus(store, company, { label: (node) => label(node, store, company), queue: () => send });
  const { message } = bus.send(BOSS, 'tell', agentNode(CODEX), 'ship it');
  return { store, bus, message };
}

test('queues a message for a Codex session elsewhere once its turn is over', async () => {
  const given: string[] = [];
  const s = codexSetUp(async (text) => void given.push(text));
  assert.equal(given.length, 0, 'still working');
  assert.equal(s.bus.willHear(s.message, CODEX), true);
  s.store.upsert(agent(CODEX, { source: 'codex', status: 'waiting' }));
  await s.bus.deliver();
  await s.bus.deliver();
  assert.equal(given.length, 1);
  assert.match(given[0]!, /^\[AgentWatch message[\s\S]*ship it/);
  assert.equal(s.message.delivered?.how, 'queue');
});

test('a message that could not be queued waits in the inbox', async () => {
  const s = codexSetUp(async () => {
    throw new Error('no codex');
  });
  s.store.upsert(agent(CODEX, { source: 'codex', status: 'idle' }));
  await s.bus.deliver();
  assert.equal(s.message.delivered, undefined);
  assert.equal(s.bus.inColleagueTurn(CODEX), false);
  assert.equal(s.bus.readInbox(CODEX).length, 1);
});

test('only an open Codex session can be queued for', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-'));
  const queue = codexQueue(root);
  assert.equal(queue(CODEX), undefined);
  fs.mkdirSync(path.join(root, 'thread-writer-locks'));
  fs.writeFileSync(path.join(root, 'thread-writer-locks', `${CODEX.slice(6)}.lock`), '');
  assert.equal(typeof queue(CODEX), 'function');
  assert.equal(queue('claude:abc'), undefined);
});
