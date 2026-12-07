import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { findProcessParents, linkByProcessTree } from '../src/core/hierarchy.ts';
import { Store } from '../src/core/store.ts';
import { emptyTokens, type Agent } from '../src/core/types.ts';
import { listProcesses, ProcessScanner, startedMs, type ProcessInfo } from '../src/platform/processes.ts';

const agent = (id: string, extra: Partial<Agent> = {}): Agent => ({
  id,
  source: id.startsWith('codex') ? 'codex' : 'claude',
  status: 'running',
  tokens: emptyTokens(),
  ...extra,
});

const proc = (pid: number, name: string, started = '2026-12-07 10:00:00'): ProcessInfo => ({
  pid,
  parentPid: 0,
  name,
  command: name,
  path: '',
  started,
});

/** systeminformation reuses its last process list for 500 ms, which would hide a new child. */
const pastListCache = () => new Promise((resolve) => setTimeout(resolve, 600));

const at = (seconds: number) => new Date(Date.parse('2026-12-07T10:00:00') + seconds * 1000).toISOString();

// 10 claude -> 20 bash -> 30 node -> 40 codex
const parents = new Map([[40, 30], [30, 20], [20, 10], [10, 1]]);
const tree = { parents, agents: new Map([[10, proc(10, 'claude')], [40, proc(40, 'codex')]]) };

test('links a Codex thread to the Claude session whose shell started it', () => {
  const agents = [agent('claude:a', { pid: 10 }), agent('codex:b', { startedAt: at(1) })];
  assert.deepEqual(findProcessParents(agents, tree), [['codex:b', 'claude:a']]);
});

test('does not guess when the match is ambiguous or the times do not fit', () => {
  const session = agent('claude:a', { pid: 10 });
  const two = [session, agent('codex:b', { startedAt: at(1) }), agent('codex:c', { startedAt: at(2) })];
  assert.deepEqual(findProcessParents(two, tree), []);
  assert.deepEqual(findProcessParents([session, agent('codex:old', { startedAt: at(-3600) })], tree), []);
  const twoProcesses = { parents, agents: new Map([...tree.agents, [50, proc(50, 'codex')]]) };
  assert.deepEqual(findProcessParents([session, agent('codex:b', { startedAt: at(1) })], twoProcesses), []);
});

test('survives a loop in the process table', () => {
  const loop = { parents: new Map([[10, 20], [20, 10]]), agents: new Map<number, ProcessInfo>() };
  assert.deepEqual(findProcessParents([agent('claude:a', { pid: 10 })], loop), []);
});

test('a link survives later adapter updates, and a recorded parent wins over it', () => {
  const store = new Store();
  store.upsert(agent('claude:a'));
  store.upsert(agent('codex:b'));
  store.link('codex:b', 'claude:a');
  store.upsert(agent('codex:b', { title: 'new' }));
  assert.equal(store.get('codex:b')?.parentId, 'claude:a');
  store.upsert(agent('codex:b', { parentId: 'codex:own' }));
  assert.equal(store.get('codex:b')?.parentId, 'codex:own');
});

test('finds a real parent and child process on this platform', { timeout: 60_000 }, async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  try {
    await new Promise((resolve) => child.once('spawn', resolve));
    await pastListCache();
    const scanner = new ProcessScanner();
    await scanner.scan();
    const store = new Store();
    store.upsert(agent('claude:parent', { pid: process.pid }));
    store.upsert(agent('claude:child', { pid: child.pid }));
    linkByProcessTree(store, scanner);
    assert.equal(store.get('claude:child')?.parentId, 'claude:parent');
    assert.equal(store.get('claude:parent')?.parentId, undefined);
  } finally {
    child.kill();
  }
});

test('process start times are read correctly on this platform', { timeout: 60_000 }, async () => {
  const before = Date.now();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  try {
    await new Promise((resolve) => child.once('spawn', resolve));
    await pastListCache();
    const found = (await listProcesses()).find((p) => p.pid === child.pid);
    assert.ok(found);
    assert.ok(Math.abs(startedMs(found) - before) < 5_000, `start time off: ${found.started}`);
  } finally {
    child.kill();
  }
});
