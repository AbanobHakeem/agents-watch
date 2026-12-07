import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentSourceOf, listProcesses } from '../src/platform/processes.ts';

test('recognises agent binaries on every platform', () => {
  assert.equal(agentSourceOf({ name: 'claude' }), 'claude');
  assert.equal(agentSourceOf({ name: 'Claude.exe' }), 'claude');
  assert.equal(agentSourceOf({ name: 'codex.exe' }), 'codex');
  assert.equal(agentSourceOf({ name: 'ollama' }), 'local');
  assert.equal(agentSourceOf({ name: 'node' }), undefined);
  assert.equal(agentSourceOf({ name: 'claude-helper' }), undefined);
});

test('process list works on this platform and contains this process', { timeout: 60_000 }, async () => {
  const list = await listProcesses();
  const me = list.find((p) => p.pid === process.pid);
  assert.ok(me, 'own process not found in the process list');
  assert.equal(me.parentPid, process.ppid);
});
