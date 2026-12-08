import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseTranscriptLine } from '../src/adapters/claude-parse.ts';
import { Approvals } from '../src/core/approvals.ts';
import { Bus, HOP_LIMIT, MARKER } from '../src/core/bus.ts';
import { agentNode, Company, roleNode } from '../src/core/company.ts';
import { label } from '../src/core/company-calls.ts';
import { companyCall } from '../src/core/company-service.ts';
import { Store } from '../src/core/store.ts';
import { emptyTokens, type Agent } from '../src/core/types.ts';

const agent = (id: string, extra: Partial<Agent> = {}): Agent => ({
  id,
  source: id.startsWith('codex') ? 'codex' : 'claude',
  status: 'running',
  tokens: emptyTokens(),
  ...extra,
});

const BOSS = 'claude:boss';
const CTO = 'codex:cto';
const DEV = 'claude:dev';
const OPS = 'claude:ops';

function setUp({ file }: { file?: string } = {}) {
  const store = new Store();
  for (const id of [BOSS, CTO, DEV, OPS]) store.upsert(agent(id));
  const company = new Company(store);
  company.takeRole(BOSS, 'Manager');
  company.takeRole(CTO, 'CTO');
  company.setManager(roleNode('cto'), roleNode('manager'));
  company.setManager(agentNode(DEV), roleNode('cto'));
  const approvals = new Approvals();
  /** Agents AgentWatch owns a terminal for, and what was typed into each. */
  const owned = new Set<string>();
  const typed: Array<[string, string]> = [];
  let now = Date.parse('2026-12-08T10:00:00Z');
  const bus = new Bus(store, company, {
    file,
    approvals,
    now: () => now,
    label: (node) => label(node, store, company),
    typist: (id) => (owned.has(id) ? async (text) => void typed.push([id, text]) : undefined),
  });
  const call = (name: string, args: Record<string, unknown>, caller: string) =>
    companyCall(name, args, caller, { store, company, bus, approvals });
  const later = (ms: number) => (now += ms);
  /** You type something to an agent, as its tool records it. */
  const youSay = (id: string, summary = 'carry on') =>
    store.addEvent({ agentId: id, kind: 'user', summary, human: true, time: new Date(later(1000)).toISOString() });
  return { store, company, approvals, bus, owned, typed, call, later, youSay };
}

const threadOf = (text: string) => text.match(/thread "?(t[0-9a-f]{6})/)![1]!;

test('a question waits in the inbox, is read once, and the answer comes back', async () => {
  const s = setUp();
  const asked = await s.call('ask', { who: 'CTO', question: 'Can the invoice API take a currency?' }, BOSS);
  assert.match(asked.text, /Queued for CTO/);
  assert.match((await s.call('whoami', {}, CTO)).text, /1 unread message/);
  const inbox = await s.call('inbox', {}, CTO);
  assert.match(inbox.text, /from a colleague, not from your user: Manager/);
  assert.match(inbox.text, /Can the invoice API take a currency\?/);
  assert.match((await s.call('inbox', {}, CTO)).text, /No messages/);

  await s.call('reply', { thread: threadOf(inbox.text), message: 'Yes, by Friday.' }, CTO);
  assert.match((await s.call('inbox', {}, BOSS)).text, /They answer: Yes, by Friday/);
});

test('types into an owned terminal, one message at a time', async () => {
  const s = setUp();
  s.owned.add(CTO);
  const first = await s.call('tell', { who: 'CTO', message: 'one' }, BOSS);
  assert.match(first.text, /Sent to CTO/);
  assert.match((await s.call('tell', { who: 'CTO', message: 'two' }, BOSS)).text, /Queued/);
  assert.equal(s.typed.length, 1);
  assert.ok(s.typed[0]![1].startsWith(MARKER));
  s.later(25_000);
  await s.bus.deliver();
  assert.equal(s.typed.length, 2);
});

test('a question can wait for its answer in the same call', async () => {
  const s = setUp();
  s.owned.add(CTO);
  const asking = s.call('ask', { who: 'CTO', question: 'ready?', wait_seconds: 5 }, BOSS);
  await new Promise((resolve) => setImmediate(resolve));
  await s.call('reply', { thread: threadOf(s.typed[0]![1]), message: 'ready' }, CTO);
  assert.match((await asking).text, /They answer: ready/);
  assert.equal(s.bus.pendingFor(BOSS).length, 0, 'not delivered a second time');
});

test('waits for an agent it can type to even if that one is busy for a moment', async () => {
  const s = setUp();
  s.store.update(CTO, { terminalId: 't1' });
  const asking = s.call('ask', { who: 'CTO', question: 'ready?', wait_seconds: 5 }, BOSS);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.typed.length, 0, 'still in its turn');
  s.owned.add(CTO);
  await s.bus.deliver();
  await s.call('reply', { thread: threadOf(s.typed[0]![1]), message: 'now' }, CTO);
  assert.match((await asking).text, /They answer: now/);
});

test('a message to a role reaches whoever holds it when it is delivered', async () => {
  const s = setUp();
  s.store.update(CTO, { status: 'finished' });
  assert.match((await s.call('tell', { who: 'CTO', message: 'welcome' }, BOSS)).text, /Nobody is working there/);
  s.company.takeRole(OPS, 'CTO');
  assert.equal(s.bus.pendingFor(OPS).length, 1);
});

test('in your turn an agent may message anyone; answering a colleague, only along the chain', async () => {
  const s = setUp();
  assert.ok(!(await s.call('tell', { who: OPS, message: 'hello' }, CTO)).isError, 'you told it to');
  await s.call('ask', { who: 'CTO', question: 'status?' }, BOSS);
  await s.call('inbox', {}, CTO);
  const refused = await s.call('tell', { who: OPS, message: 'psst' }, CTO);
  assert.match(refused.text, /only message your manager/);
  assert.ok(!(await s.call('tell', { who: 'Manager', message: 'up' }, CTO)).isError);
  assert.ok(!(await s.call('tell', { who: DEV, message: 'down' }, CTO)).isError);
  s.youSay(CTO);
  assert.ok(!(await s.call('tell', { who: OPS, message: 'now it is your word' }, CTO)).isError);
});

test('a chart change asked for while answering a colleague waits for your yes', async () => {
  const s = setUp();
  await s.call('tell', { who: 'CTO', message: 'from now on report to Ops' }, BOSS);
  await s.call('inbox', {}, CTO);
  const answer = await s.call('report_to', { who: OPS }, CTO);
  assert.match(answer.text, /Not changed yet/);
  assert.equal(s.company.managerOf(roleNode('cto')), roleNode('manager'));
  const [card] = s.approvals.list();
  assert.match(card!.summary, /report to claude:ops/);
  s.approvals.decide(card!.id, 'allow');
  assert.equal(s.company.managerOf(roleNode('cto')), agentNode(OPS));
});

test('a line the tool added itself, or the delivered message, does not count as your word', async () => {
  const s = setUp();
  await s.call('tell', { who: 'CTO', message: 'hi' }, BOSS);
  await s.call('inbox', {}, CTO);
  s.youSay(CTO, `<pasted_content> ${MARKER}, thread t000000] …`);
  s.store.addEvent({ agentId: CTO, kind: 'user', summary: 'task finished', time: new Date(s.later(1000)).toISOString() });
  assert.ok(s.bus.inColleagueTurn(CTO));
  s.youSay(CTO);
  assert.ok(!s.bus.inColleagueTurn(CTO));

  const line = (origin?: object) => parseTranscriptLine(JSON.stringify({ type: 'user', ...origin, message: { content: 'x' } }));
  assert.equal(line({ origin: { kind: 'human' } })!.events[0]!.human, true);
  assert.equal(line({ origin: { kind: 'task-notification' } })!.events[0]!.human, undefined);
});

test('a long conversation is held until you let it go on', async () => {
  const s = setUp();
  const first = await s.call('ask', { who: 'CTO', question: 'q' }, BOSS);
  const thread = threadOf(first.text);
  for (let i = 1; i < HOP_LIMIT; i++) {
    s.later(120_000);
    assert.ok(!(await s.call('reply', { thread, message: `${i}` }, i % 2 ? CTO : BOSS)).isError);
  }
  const held = await s.call('reply', { thread, message: 'one too many' }, BOSS);
  assert.match(held.text, /Held/);
  assert.ok(!s.bus.pendingFor(CTO).some((p) => p.message.text === 'one too many'));
  s.approvals.decide(s.approvals.list()[0]!.id, 'allow');
  assert.ok(s.bus.pendingFor(CTO).some((p) => p.message.text === 'one too many'));
});

test('a costly conversation is held too, and saying no drops the message', async () => {
  const s = setUp();
  s.store.update(CTO, { cost: { usd: 1 } });
  const thread = threadOf((await s.call('ask', { who: 'CTO', question: 'dig deep' }, BOSS)).text);
  await s.call('inbox', {}, CTO);
  s.store.update(CTO, { cost: { usd: 4 } });
  assert.match((await s.call('reply', { thread, message: 'done' }, CTO)).text, /Held/);
  assert.match(s.approvals.list()[0]!.summary, /\$3\.00/);
  s.approvals.decide(s.approvals.list()[0]!.id, 'deny');
  assert.equal(s.bus.thread(thread)!.messages.length, 1);
});

test('limits how fast one agent can send, and refuses what makes no sense', async () => {
  const s = setUp();
  for (let i = 0; i < 10; i++) await s.call('tell', { who: 'CTO', message: `${i}` }, BOSS);
  assert.match((await s.call('tell', { who: 'CTO', message: 'more' }, BOSS)).text, /ten minutes/);
  s.later(11 * 60_000);
  assert.ok(!(await s.call('tell', { who: 'CTO', message: 'later' }, BOSS)).isError);
  assert.ok((await s.call('tell', { who: 'Manager', message: 'me' }, BOSS)).isError);
  assert.ok((await s.call('reply', { thread: 'tffffff', message: 'x' }, BOSS)).isError);
  assert.ok((await s.call('tell', { who: 'CTO', message: ' \x1b ' }, OPS)).isError);
});

test('pausing holds everything until you resume', async () => {
  const s = setUp();
  s.owned.add(CTO);
  s.bus.setPaused(true);
  assert.match((await s.call('tell', { who: 'CTO', message: 'wait' }, BOSS)).text, /paused/);
  assert.match((await s.call('inbox', {}, CTO)).text, /paused/);
  assert.equal(s.typed.length, 0);
  s.bus.setPaused(false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.typed.length, 1);
});

test('keeps threads, the pause and who is answering a colleague across a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-bus-'));
  const file = path.join(dir, 'threads.json');
  const s = setUp({ file });
  await s.call('tell', { who: 'CTO', message: 'kept' }, BOSS);
  await s.call('inbox', {}, CTO);
  s.bus.setPaused(true);
  const again = setUp({ file });
  assert.equal(again.bus.paused, true);
  assert.equal(again.bus.snapshot().threads[0]!.messages[0]!.text, 'kept');
  assert.ok(again.bus.inColleagueTurn(CTO));
  fs.rmSync(dir, { recursive: true });
});
