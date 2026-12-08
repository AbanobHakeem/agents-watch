import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error: plain JavaScript from the page
import { chartForest } from '../web/chart.js';

const agent = (id: string, extra: Record<string, unknown> = {}) => ({ id, source: 'claude', status: 'running', ...extra });

test('draws roles, reports and the agents not in the chart yet', () => {
  const agents = [agent('a', { name: 'boss' }), agent('b'), agent('c'), agent('sub', { parentId: 'a', role: 'Explore' })];
  const company = {
    roles: [{ id: 'manager', title: 'Manager', holder: 'a', history: [{ agent: 'a', from: '' }] }],
    reportsTo: { 'agent:b': 'role:manager', 'agent:ghost': 'role:manager' },
  };
  const { roots, loose } = chartForest(agents, company);
  assert.deepEqual(roots.map((n: any) => n.key), ['role:manager']);
  assert.equal(roots[0].agent.id, 'a');
  assert.deepEqual(roots[0].children.map((n: any) => n.key), ['agent:b'], 'agents no longer listed are left out');
  assert.deepEqual(loose.map((n: any) => n.key), ['agent:c'], 'subagents are not members');
});

test('a role whose holder finished is vacant and remembers who held it', () => {
  const agents = [agent('a', { status: 'finished', name: 'old cto' })];
  const company = { roles: [{ id: 'cto', title: 'CTO', holder: 'a', history: [{ agent: 'a', from: '' }] }], reportsTo: {} };
  const [cto] = chartForest(agents, company).roots;
  assert.equal(cto.vacant, true);
  assert.equal(cto.agent, undefined);
  assert.equal(cto.lastHolder.id, 'a');
  assert.equal(chartForest(agents, company).loose.length, 0, 'its old holder is not listed twice');
});

test('says why a message has not arrived, and lists the newest conversation first', async () => {
  // @ts-expect-error: plain JavaScript from the page
  const { newestFirst, undelivered } = await import('../web/threads.js');
  const state = { paused: false, recipient: {}, canType: false };
  assert.equal(undelivered({ delivered: {} }, state), '');
  assert.match(undelivered({}, state), /inbox/);
  assert.match(undelivered({}, { ...state, canType: true }), /turn to end/);
  assert.match(undelivered({}, { ...state, atTurnEnd: true }), /next turn ends/);
  assert.match(undelivered({}, { ...state, recipient: undefined }), /nobody/);
  assert.match(undelivered({}, { ...state, paused: true }), /paused/);
  assert.match(undelivered({ held: true }, state), /your answer/);
  const thread = (id: string, at: string) => ({ id, messages: [{ at }] });
  const sorted = newestFirst([thread('a', '1'), thread('b', '2'), { id: 'empty', messages: [] }]);
  assert.deepEqual(sorted.map((t: any) => t.id), ['b', 'a']);
});
