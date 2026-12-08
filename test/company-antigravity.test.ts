import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { AntigravityAdapter } from '../src/adapters/antigravity.ts';
import { canonical, parseStep } from '../src/adapters/antigravity-parse.ts';
import { Bus } from '../src/core/bus.ts';
import { agentNode, Company } from '../src/core/company.ts';
import { label, underAntigravity } from '../src/core/company-calls.ts';
import { handleHook } from '../src/core/hook-handler.ts';
import { ERRAND_PREFACE, MAIL_NOTICE } from '../src/core/notices.ts';
import { DEFAULT_RULES } from '../src/core/rules.ts';
import { Store } from '../src/core/store.ts';
import { Approvals } from '../src/core/approvals.ts';
import { emptyTokens, type Agent } from '../src/core/types.ts';
import { antigravityStatus, setAntigravity } from '../src/platform/antigravity-config.ts';
import { ProcessScanner } from '../src/platform/processes.ts';

function folder(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-agy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A call as the IDE writes it: each argument is JSON inside a string. */
const mcpCall = (tool: string, args: object, server = 'agentwatch') => ({
  name: 'call_mcp_tool',
  args: { ServerName: JSON.stringify(server), ToolName: JSON.stringify(tool), Arguments: JSON.stringify(args) },
});
const planner = (...calls: object[]) =>
  JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: new Date().toISOString(), tool_calls: calls });

function adapterWith(t: TestContext) {
  const dir = folder(t);
  const brain = path.join(dir, 'brain');
  const write = (id: string, ...lines: string[]) => {
    const logs = path.join(brain, id, '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.appendFileSync(path.join(logs, 'transcript.jsonl'), lines.map((l) => `${l}\n`).join(''));
  };
  const store = new Store();
  const adapter = new AntigravityAdapter(store, new ProcessScanner(), { brain, conversations: dir, summaries: path.join(dir, 'none.db') });
  return { store, adapter, write };
}

test('notes its own company calls and marks only what you typed as yours', () => {
  const parsed = parseStep(planner(mcpCall('ask', { who: 'CTO', question: 'why' }), mcpCall('search', {}, 'figma')))!;
  assert.deepEqual(parsed.calls, [{ tool: 'ask', args: canonical({ question: 'why', who: 'CTO' }) }]);
  const typed = parseStep(JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>go</USER_REQUEST>' }))!;
  assert.equal(typed.events[0]!.human, true);
  const other = parseStep(JSON.stringify({ type: 'USER_INPUT', content: 'a note the IDE added' }))!;
  assert.equal(other.events[0]!.human, undefined);
});

test('traces a company call to the conversation whose transcript holds it, once', async (t) => {
  const s = adapterWith(t);
  s.write('one', planner(mcpCall('take_role', { title: 'COO' })));
  s.write('two', planner(mcpCall('whoami', {})));
  assert.equal(await s.adapter.callerOf('take_role', { title: 'COO' }), 'antigravity:one');
  assert.ok(s.store.get('antigravity:one'), 'the agent is listed by the time it is named');
  assert.equal(await s.adapter.callerOf('take_role', { title: 'COO' }), undefined, 'one call, one answer');
  assert.equal(await s.adapter.callerOf('whoami', {}), 'antigravity:two');
  assert.equal(await s.adapter.callerOf('inbox', {}), undefined);

  // A call that never arrived is forgotten once the model has moved on.
  s.write('one', planner(mcpCall('inbox', {})));
  s.write('one', planner());
  assert.equal(await s.adapter.callerOf('inbox', {}), undefined);

  s.write('one', planner(mcpCall('colleagues', {})));
  assert.equal(await s.adapter.callerOf('colleagues', {}, Date.now() + 60 * 60_000), undefined, 'too old');
});

test('arguments written differently count only when one conversation could have meant it', async (t) => {
  const s = adapterWith(t);
  s.write('one', planner(mcpCall('tell', { who: 'CTO', message: 'a' })));
  assert.equal(await s.adapter.callerOf('tell', { who: 'CTO', message: 'a', extra: 1 }), 'antigravity:one');
  s.write('one', planner(mcpCall('tell', { who: 'CTO', message: 'b' })));
  s.write('two', planner(mcpCall('tell', { who: 'CTO', message: 'c' })));
  assert.equal(await s.adapter.callerOf('tell', { who: 'CTO', message: 'd' }), undefined);
});

test('knows a process that Antigravity started', () => {
  const tree = { agents: new Map<number, any>([[10, { name: 'antigravity-ide' }]]), parents: new Map([[30, 20], [20, 10], [40, 1]]) };
  const source = (p: { name: string }) => (p.name === 'antigravity-ide' ? 'antigravity' : undefined);
  assert.equal(underAntigravity(30, tree, source), true);
  assert.equal(underAntigravity(40, tree, source), false);
});

const ID = 'antigravity:11111111-2222-3333-4444-555555555555';

function company() {
  const store = new Store();
  const agent = (id: string, source: Agent['source'], status: Agent['status']): Agent => ({ id, source, status, tokens: emptyTokens() });
  store.upsert(agent('claude:boss', 'claude', 'waiting'));
  store.upsert(agent(ID, 'antigravity', 'running'));
  const chart = new Company(store);
  let installed = true;
  const bus = new Bus(store, chart, { label: (node) => label(node, store, chart), antigravityHook: () => installed });
  const stop = (extra: object = {}) =>
    handleHook(
      { hook_event_name: 'AntigravityStop', conversationId: ID.slice('antigravity:'.length), terminationReason: 'model_stop', ...extra },
      { approvals: new Approvals(), rules: () => DEFAULT_RULES, watching: () => true, bus },
      new AbortController().signal,
    );
  return { store, chart, bus, stop, uninstall: () => (installed = false) };
}

test('is told of mail as its turn ends, once, and not after an error', async () => {
  const s = company();
  assert.equal(await s.stop(), undefined, 'nothing to say');
  s.bus.send('claude:boss', 'ask', agentNode(ID), 'ready?');
  assert.equal(await s.stop({ error: 'quota' }), undefined);
  assert.equal(await s.stop({ terminationReason: 'user_cancelled' }), undefined);
  s.bus.setPaused(true);
  assert.equal(await s.stop(), undefined);
  s.bus.setPaused(false);
  assert.deepEqual(await s.stop(), { decision: 'continue', reason: MAIL_NOTICE });
  assert.equal(await s.stop(), undefined, 'an unread message does not keep it going');
  assert.equal(s.bus.readInbox(ID).length, 1);
});

test('takes what you ask from the page with it at the end of its turn', async () => {
  const s = company();
  s.chart.takeRole('claude:boss', 'Manager');
  assert.equal(s.bus.reachable(ID), true);
  s.bus.askThrough(ID, 'role:manager', 'what next?');
  assert.equal(s.bus.snapshot().errands.length, 1);
  const answer = (await s.stop()) as { reason: string };
  assert.ok(answer.reason.startsWith(ERRAND_PREFACE));
  assert.match(answer.reason, /what next\?/);
  assert.equal(s.bus.snapshot().errands.length, 0);

  s.uninstall();
  assert.throws(() => s.bus.askThrough(ID, 'role:manager', 'x'), /aw company install/);
});

test('adds one entry to each settings file and takes only that out again', (t) => {
  const root = folder(t);
  const config = path.join(root, 'config');
  fs.mkdirSync(config);
  const mcp = path.join(config, 'mcp_config.json');
  const hooks = path.join(config, 'hooks.json');
  fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { figma: { command: 'x' } } }), { mode: 0o600 });

  setAntigravity(true, root);
  const added = JSON.parse(fs.readFileSync(mcp, 'utf8'));
  assert.deepEqual(Object.keys(added.mcpServers), ['figma', 'agentwatch']);
  assert.match(added.mcpServers.agentwatch.args[0], /mcp\.ts$/);
  const stop = JSON.parse(fs.readFileSync(hooks, 'utf8')).agentwatch.Stop[0];
  assert.match(stop.command, /hook\.ts.? antigravity-stop$/);
  assert.deepEqual(antigravityStatus(root), { tools: true, hook: true });
  if (process.platform !== 'win32') assert.equal(fs.statSync(mcp).mode & 0o777, 0o600);

  setAntigravity(false, root);
  assert.deepEqual(JSON.parse(fs.readFileSync(mcp, 'utf8')), { mcpServers: { figma: { command: 'x' } } });
  assert.deepEqual(JSON.parse(fs.readFileSync(hooks, 'utf8')), {});
  assert.deepEqual(antigravityStatus(root), { tools: false, hook: false });

  fs.writeFileSync(hooks, '{ broken');
  assert.throws(() => setAntigravity(true, root), /not valid JSON/);
  assert.deepEqual(JSON.parse(fs.readFileSync(mcp, 'utf8')), { mcpServers: { figma: { command: 'x' } } }, 'nothing half done');
});
