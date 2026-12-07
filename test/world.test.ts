import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error plain JavaScript served to the browser
import { layoutRoom, placeOf, pointFor } from '../web/world-logic.js';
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
