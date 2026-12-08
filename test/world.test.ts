import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error plain JavaScript served to the browser
import { layoutMeeting, layoutRoom, MEETING_MS, meetingsNow, placeOf, pointFor } from '../web/world-logic.js';
// @ts-expect-error plain JavaScript served to the browser
import { stateOf } from '../web/state.js';

const at = (agent: object) => placeOf(agent, stateOf(agent));

test('each agent walks to where its work is', () => {
  assert.deepEqual(at({ status: 'running', lastAction: 'Bash: npm test' }), { station: 'rack', pose: 'busy' });
  assert.deepEqual(at({ status: 'running', lastAction: 'Run: make' }), { station: 'rack', pose: 'busy' });
  assert.equal(at({ status: 'running', lastAction: 'Grep TODO' }).station, 'shelf');
  assert.equal(at({ status: 'running', lastAction: 'Search: formatPrice' }).station, 'shelf');
  assert.equal(at({ status: 'running', lastAction: 'Subagent: find the bug' }).station, 'board');
  assert.deepEqual(at({ status: 'running', lastAction: 'Edit App.tsx' }), { station: 'desk', pose: 'type' });
  assert.deepEqual(at({ status: 'running', blocked: 'permission' }), { station: 'desk-front', pose: 'ask' });
  assert.equal(at({ status: 'waiting' }).station, 'coffee');
  assert.deepEqual(at({ status: 'idle' }), { station: 'couch', pose: 'sleep' });
  assert.deepEqual(at({ status: 'finished' }), { station: 'desk', pose: 'off' });
});

test('everyone gets a desk, and the room grows with them', () => {
  const small = layoutRoom(3);
  const big = layoutRoom(9);
  assert.equal(big.desks.length, 9);
  assert.ok(big.height > small.height);
  const xs = new Set(big.desks.map((d: { x: number; y: number }) => `${d.x},${d.y}`));
  assert.equal(xs.size, 9);
  assert.ok(big.desks.every((d: { x: number }) => d.x > 0 && d.x < 100));
  // Two agents at the coffee machine do not stand on each other.
  const a = pointFor({ station: 'coffee' }, 0, small, 0);
  const b = pointFor({ station: 'coffee' }, 1, small, 1);
  assert.notEqual(a.x, b.x);
});

test('two agents meet for a while after one is given what the other said', () => {
  const at = '2026-12-08T10:00:00.000Z';
  const now = Date.parse(at) + 1000;
  const message = (from: string, to: string | undefined, text = 'hi') => ({ fromAgent: from, text, ...(to && { delivered: { agent: to, at } }) });
  const thread = (...messages: object[]) => ({ messages });
  const everyone = () => true;

  const [first] = meetingsNow([thread(message('b', 'a', 'question'))], everyone, now);
  assert.deepEqual([first.left, first.right, first.speaker, first.text], ['a', 'b', 'b', 'question']);
  // The answer swaps who speaks, not where they sit.
  const [answered] = meetingsNow([thread(message('b', 'a'), message('a', 'b', 'yes'))], everyone, now);
  assert.deepEqual([answered.left, answered.speaker], ['a', 'a']);

  assert.deepEqual(meetingsNow([thread(message('a', undefined))], everyone, now), [], 'not arrived yet');
  assert.deepEqual(meetingsNow([thread(message('a', 'b'))], everyone, now + MEETING_MS), [], 'over');
  assert.deepEqual(meetingsNow([thread(message('a', 'b'))], (id: string) => id !== 'b', now), [], 'one cannot come');
  assert.equal(meetingsNow([thread(message('a', 'b')), thread(message('c', 'a')), thread(message('c', 'd'))], everyone, now).length, 2, 'one table each');
});

test('the meeting room seats two at each table and grows by rows', () => {
  const one = layoutMeeting(1);
  assert.equal(one.tables[0].x, 50);
  assert.ok(one.seats[0][0].x < 50 && one.seats[0][1].x > 50);
  const three = layoutMeeting(3);
  assert.ok(three.height > one.height && three.tables[2].y > three.tables[0].y);
});
