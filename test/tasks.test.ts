import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Approvals } from '../src/core/approvals.ts';
import { handleHook } from '../src/core/hook-handler.ts';
import { costOf } from '../src/core/pricing.ts';
import { tierWarning } from '../src/core/roles.ts';
import { DEFAULT_RULES, evaluate, type Rule } from '../src/core/rules.ts';
import { Store } from '../src/core/store.ts';
import { taskKey, Tasks } from '../src/core/tasks.ts';
import { emptyTokens, type Agent } from '../src/core/types.ts';
import { branchOf } from '../src/platform/repo.ts';
import { startServer } from '../src/server.ts';

const near = (actual: number | undefined, expected: number) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test('cost follows the model, the kind of cache write, fast mode and long small-model prompts', () => {
  const million = { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 2e6, write1h: 1e6 };
  near(costOf('claude-opus-5-5', million), 4 + 20 + 0.2 + 5 + 8);
  near(costOf('claude-opus-5-5', { ...million, fast: true }), 2 * (4 + 20 + 0.2 + 5 + 8));
  const small = { ...emptyTokens(), input: 50_000 };
  near(costOf('claude-haiku-5-5', small), 0.005);
  near(costOf('claude-haiku-5-5', { ...small, input: 150_000 }), 0.075);
  near(costOf('claude-haiku-4-5-20251001', small), 0.05);
  assert.equal(costOf('gpt-5.5', small), undefined);
  assert.equal(costOf(undefined, small), undefined);
});

test('warns only when a role runs on a dearer model than planned', () => {
  assert.match(tierWarning('implementer', 'claude-opus-5-5')!, /top-tier.*coder is planned on the mid tier/);
  assert.equal(tierWarning('implementer', 'claude-haiku-5-5'), undefined);
  assert.equal(tierWarning('code-reviewer', 'claude-opus-5-5'), undefined);
  assert.equal(tierWarning('Explore', 'claude-opus-5-5'), undefined);
  assert.equal(tierWarning('implementer', 'gpt-5.5'), undefined);
});

const agent = (id: string, extra: Partial<Agent> = {}): Agent => ({
  id,
  source: 'claude',
  status: 'running',
  repo: '/w/shop',
  branch: 'export',
  tokens: emptyTokens(),
  lastEventAt: '2026-12-07T10:00:00.000Z',
  ...extra,
});
const spent = (usd: number, branch = 'export') => ({ usd, byBranch: { [branch]: usd } });
const KEY = taskKey('/w/shop', 'export');

test('a task moves through the stages with the roles on it, and you have the last word', () => {
  const store = new Store();
  let now = Date.parse('2026-12-07T12:00:00.000Z');
  const tasks = new Tasks(store, undefined, () => now);
  const stage = () => tasks.list().find((t) => t.key === KEY)!.stage;
  const at = (minute: number) => `2026-12-07T10:${String(minute).padStart(2, '0')}:00.000Z`;

  store.upsert(agent('main', { cost: spent(1) }));
  assert.equal(stage(), 'implement');
  store.upsert(agent('p', { role: 'planner', lastEventAt: at(1) }));
  assert.equal(stage(), 'plan');
  // A session without a role keeps working: that says nothing about the stage.
  store.upsert(agent('main', { lastEventAt: at(2), cost: spent(2) }));
  assert.equal(stage(), 'plan');
  store.upsert(agent('r', { role: 'reviewer', lastEventAt: at(3), cost: spent(0.5) }));
  assert.equal(stage(), 'review');
  store.upsert(agent('r', { role: 'reviewer', lastEventAt: at(3), status: 'finished', cost: spent(0.5) }));
  assert.equal(stage(), 'merge');
  assert.equal(store.get('main')!.stage, 'merge'); // also the agents doing nothing now

  assert.equal(tasks.setStage(KEY, 'merged'), true);
  assert.equal(store.get('main')!.stage, 'merged');
  now += 1000;
  store.upsert(agent('c', { role: 'implementer', lastEventAt: '2026-12-08T10:00:00.000Z' }));
  assert.equal(stage(), 'merged');
  assert.deepEqual(tasks.week(), { merged: 1, costPerMerge: 2.5 });
  now += 8 * 24 * 60 * 60_000;
  assert.deepEqual(tasks.week(), { merged: 0, costPerMerge: undefined });
});

test('cost is counted once per agent, split by branch, and survives a restart', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-tasks-'));
  const file = path.join(dir, 'tasks.json');
  const first = new Store();
  const tasks = new Tasks(first, file, () => Date.parse('2026-12-07T12:00:00.000Z'));
  first.upsert(agent('main', { cost: { usd: 9, byBranch: { export: 3, other: 4, main: 2 } } }));
  tasks.flush();

  const store = new Store();
  const again = new Tasks(store, file, () => Date.parse('2026-12-07T13:00:00.000Z'));
  store.upsert(agent('main', { cost: spent(3) }));
  store.remove('main');
  const costs = Object.fromEntries(again.list().map((t) => [t.branch, t.cost?.usd]));
  assert.deepEqual(costs, { export: 3, other: 4 }); // work on main is not a task
  await fs.rm(dir, { recursive: true, force: true });
});

test('the branch comes from the folder for tools that do not record one, also in a worktree', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-branch-'));
  const git = path.join(dir, 'repo', '.git');
  await fs.mkdir(path.join(git, 'worktrees', 'wt'), { recursive: true });
  await fs.writeFile(path.join(git, 'HEAD'), 'ref: refs/heads/feature/a\n');
  await fs.writeFile(path.join(git, 'worktrees', 'wt', 'HEAD'), 'ref: refs/heads/b\n');
  await fs.mkdir(path.join(dir, 'wt', 'sub'), { recursive: true });
  await fs.writeFile(path.join(dir, 'wt', '.git'), `gitdir: ${path.join(git, 'worktrees', 'wt')}\n`);
  assert.equal(branchOf(path.join(dir, 'repo')), 'feature/a');
  assert.equal(branchOf(path.join(dir, 'wt', 'sub')), 'b');

  const store = new Store();
  const tasks = new Tasks(store);
  store.upsert(agent('codex:1', { source: 'codex', branch: undefined, repo: path.join(dir, 'repo'), cwd: path.join(dir, 'repo') }));
  assert.equal(store.get('codex:1')!.branch, 'feature/a');
  assert.equal(tasks.list()[0]!.branch, 'feature/a');
  await fs.rm(dir, { recursive: true, force: true });
});

test('the plan gate shows the plan, and no rule can pass it for you', async () => {
  const approvals = new Approvals();
  const rules: Rule[] = [{ action: 'allow', tool: '*', match: '*' }];
  const ctx = { approvals, rules: () => rules, watching: () => true };
  const request = {
    hook_event_name: 'PermissionRequest',
    tool_name: 'ExitPlanMode',
    session_id: 's',
    tool_input: { plan: '1. Add the export', planFilePath: '/p.md' },
  };
  const answer = handleHook(request, ctx, new AbortController().signal);
  const [card] = approvals.list();
  assert.deepEqual([card!.gate, card!.detail, card!.canApprove], ['plan', '1. Add the export', true]);
  approvals.decide(card!.id, 'deny');
  assert.equal(((await answer) as any).hookSpecificOutput.decision.behavior, 'deny');

  assert.equal(await handleHook({ ...request, hook_event_name: 'PreToolUse' }, ctx, new AbortController().signal), undefined);
  void handleHook({ ...request, tool_input: {} }, ctx, new AbortController().signal);
  assert.equal(approvals.list()[0]!.canApprove, false);
  approvals.withdrawWhere(() => true);

  void handleHook(
    { ...request, tool_name: 'Bash', tool_input: { command: 'gh pr merge 4 --squash' } },
    { ...ctx, rules: () => DEFAULT_RULES },
    new AbortController().signal,
  );
  assert.equal(approvals.list()[0]!.gate, 'merge');
  approvals.withdrawWhere(() => true);
});

test('default rules ask before changing sensitive code, not before reading it', () => {
  for (const file_path of ['/app/auth/login.ts', 'C:\\app\\Payments\\charge.cs', '/app/db/migrations/1.sql', '/x/secrets.yml']) {
    assert.equal(evaluate(DEFAULT_RULES, 'Edit', { file_path }), 'ask', file_path);
    assert.equal(evaluate(DEFAULT_RULES, 'Read', { file_path }), undefined, file_path);
  }
  assert.equal(evaluate(DEFAULT_RULES, 'Edit', { file_path: '/app/blog/author.ts' }), undefined);
});

test('stages are changed from the page only, never with the token on disk', async () => {
  const store = new Store();
  const tasks = new Tasks(store);
  const server = await startServer({ store, tasks, port: 0 });
  store.upsert(agent('main'));
  const post = (token: string, body: object) =>
    fetch(`${server.url}api/tasks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then((r) => r.status);
  assert.equal(await post(server.adminToken, { key: KEY, stage: 'merged' }), 403);
  assert.equal(await post(server.token, { key: KEY, stage: 'shipped' }), 400);
  assert.equal(await post(server.token, { key: 'nope', stage: 'merged' }), 404);
  assert.equal(await post(server.token, { key: KEY, stage: 'merged' }), 200);
  assert.equal(tasks.list()[0]!.stage, 'merged');
  await server.close();
});
