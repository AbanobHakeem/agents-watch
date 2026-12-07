import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error plain JavaScript served to the browser
import { stateOf } from '../web/state.js';

test('a question comes before anything unread, which comes before the status', () => {
  const unread = { count: 2, error: false };
  assert.equal(stateOf({ status: 'running', blocked: 'permission' }, unread).badge, 'ask');
  assert.equal(stateOf({ status: 'waiting', blocked: 'approval' }).label, 'Needs your approval');
  assert.equal(stateOf({ status: 'running' }, unread).badge, 'new');
  assert.equal(stateOf({ status: 'running' }, { count: 1, error: true }).badge, 'error');
  assert.equal(stateOf({ status: 'running' }).badge, undefined);
  assert.equal(stateOf({ status: 'waiting' }).badge, 'turn');
  assert.equal(stateOf({ status: 'finished' }).name, 'done');
  assert.equal(stateOf({ status: 'something new' }).name, 'unknown');
});
