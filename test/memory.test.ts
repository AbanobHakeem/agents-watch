import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Approvals } from '../src/core/approvals.ts';
import { MEMORY_LABEL, notesFor, startNotes } from '../src/core/briefing.ts';
import { Bus } from '../src/core/bus.ts';
import { Company } from '../src/core/company.ts';
import { label } from '../src/core/company-calls.ts';
import { companyCall } from '../src/core/company-service.ts';
import { COMPANY_INSTRUCTIONS } from '../src/core/company-tools.ts';
import { Memory, searchQuery } from '../src/core/memory.ts';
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
const NEXT = 'claude:next';

function setUp() {
  const store = new Store();
  store.upsert(agent(BOSS, { repo: '/work/site' }));
  store.upsert(agent(CTO, { repo: '/work/api' }));
  store.upsert(agent(NEXT, { repo: '/work/api' }));
  const company = new Company(store);
  const memory = new Memory();
  const approvals = new Approvals();
  const bus = new Bus(store, company, {
    approvals,
    label: (node) => label(node, store, company),
    context: (message, reader) => notesFor(memory, message, store.get(reader)),
  });
  const call = (name: string, args: Record<string, unknown>, caller: string) =>
    companyCall(name, args, caller, { store, company, bus, memory, approvals });
  return { store, company, memory, bus, call };
}

test('searches by any of the words, ignoring the common ones, in English and Arabic', () => {
  const memory = new Memory();
  memory.add({ text: 'We bill customers in EGP and USD only', scope: 'company', author: 'You' });
  memory.add({ text: 'الفواتير تصدر بالجنيه المصري', scope: 'company', author: 'You' });
  memory.add({ text: 'Deploys happen on Sunday', scope: 'company', author: 'You', tags: ['release'] });
  assert.equal(memory.search('which currencies do we bill in?')[0]!.text, 'We bill customers in EGP and USD only');
  assert.equal(memory.search('الفواتير').length, 1);
  assert.equal(memory.search('release').length, 1, 'tags are searched too');
  assert.equal(memory.search('the of and').length, 0);
  assert.equal(searchQuery('"); DROP TABLE entries; --'), '"drop"* OR "table"* OR "entries"*');
});

test('keeps project notes to their project unless all are asked for', () => {
  const memory = new Memory();
  memory.add({ text: 'run tests with make check', scope: 'project', project: '/work/api', author: 'x' });
  memory.add({ text: 'run tests with npm test', scope: 'project', project: '/work/site', author: 'x' });
  assert.equal(memory.search('tests').length, 2);
  assert.deepEqual(memory.search('tests', { project: '/work/api' }).map((e) => e.text), ['run tests with make check']);
  assert.deepEqual(memory.essentials('/work/site').map((e) => e.text), ['run tests with npm test']);
});

test('refuses secrets, essays and floods, and keeps one copy of a repeated fact', () => {
  const memory = new Memory();
  const add = (text: string) => memory.add({ text, scope: 'company', author: 'a', authorAgent: 'claude:a' });
  assert.throws(() => add('the key is sk-abcdefghijklmnopqrstuvwxyz123456'), /password or key/);
  assert.throws(() => add('password: hunter2hunter2'), /password or key/);
  assert.throws(() => add('x'.repeat(1001)), /under 1000/);
  assert.throws(() => add('   '), /nothing/);
  assert.equal(add('one fact').id, add('one fact').id);
  for (let i = 0; i < 18; i++) add(`fact ${i}`);
  assert.throws(() => add('one more'), /ten minutes/);
});

test('your edits, pins and removals change what is found, and survive a restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-mem-'));
  const file = path.join(dir, 'company.db');
  const memory = new Memory(file);
  const old = memory.add({ text: 'ship on Friday', scope: 'company', author: 'a' });
  memory.add({ text: 'newer note', scope: 'company', author: 'a' });
  memory.edit(old.id, { text: 'ship on Monday', pinned: true });
  memory.close();
  const again = new Memory(file);
  assert.equal(again.list()[0]!.text, 'ship on Monday', 'pinned first');
  assert.equal(again.search('Friday').length, 0);
  assert.equal(again.search('Monday').length, 1);
  assert.match(again.toMarkdown(), /## Company\n\n- ship on Monday _\(a, \d{4}-\d\d-\d\d, pinned\)_/);
  assert.ok(again.remove(old.id));
  assert.equal(again.search('Monday').length, 0);
  again.close();
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0, 'only you can read it');
  fs.rmSync(dir, { recursive: true });
});

test('agents remember and recall, past messages included', async () => {
  const s = setUp();
  s.company.takeRole(CTO, 'CTO');
  assert.match((await s.call('remember', { text: 'Invoices carry a currency field', scope: 'project' }, CTO)).text, /project/);
  assert.equal(s.memory.list()[0]!.author, 'CTO, codex');
  assert.equal(s.memory.list()[0]!.project, '/work/api');
  await s.call('tell', { who: 'CTO', message: 'the currency work is due Friday' }, BOSS);
  const found = (await s.call('recall', { query: 'invoice currency' }, BOSS)).text;
  assert.match(found, /Invoices carry a currency field \(project api; CTO, codex/);
  assert.match(found, /past messages[\s\S]*due Friday/);
  assert.match((await s.call('recall', { query: 'invoice currency', scope: 'project' }, BOSS)).text, /Nothing recorded/);
  assert.ok((await s.call('remember', { text: 'x', scope: 'everywhere' }, CTO)).isError);
});

test('a message arrives with the notes that bear on it', async () => {
  const s = setUp();
  s.company.takeRole(CTO, 'CTO');
  s.memory.add({ text: 'The invoice API is versioned: /v2 only', scope: 'project', project: '/work/api', author: 'You' });
  s.memory.add({ text: 'Site invoice page uses React', scope: 'project', project: '/work/site', author: 'You' });
  await s.call('ask', { who: 'CTO', question: 'can the invoice API take a currency?' }, BOSS);
  const inbox = (await s.call('inbox', {}, CTO)).text;
  assert.ok(inbox.includes(MEMORY_LABEL));
  assert.match(inbox, /\/v2 only/);
  assert.doesNotMatch(inbox, /React/, 'another project\'s notes are not pushed at it');
});

test('whoever takes over a role hears what the last holder left', async () => {
  const s = setUp();
  await s.call('take_role', { title: 'CTO' }, CTO);
  await s.call('remember', { text: 'Half way through moving to Postgres', scope: 'project' }, CTO);
  await s.call('tell', { who: 'CTO', message: 'please finish the migration' }, BOSS);
  s.store.update(CTO, { status: 'finished' });
  const took = (await s.call('take_role', { title: 'CTO' }, NEXT)).text;
  assert.match(took, /held CTO before you:\n- Half way through moving to Postgres/);
  assert.match(took, /Recent messages to and from CTO:[\s\S]*finish the migration/);
});

test('starting notes are short enough to be kept with the instructions', () => {
  const memory = new Memory();
  assert.equal(startNotes(memory, '/work/api'), '');
  for (let i = 0; i < 20; i++) memory.add({ text: `decision number ${i} ${'long '.repeat(60)}`, scope: 'company', author: 'You' });
  const notes = startNotes(memory, '/work/api');
  assert.match(notes, /decision number 19/);
  assert.ok(COMPANY_INSTRUCTIONS.length + 2 + notes.length < 2048, `${COMPANY_INSTRUCTIONS.length + notes.length}`);
});

test('the page changes memory; the token on disk may only get starting notes', async () => {
  const { startServer } = await import('../src/server.ts');
  // @ts-expect-error: plain JavaScript from the page
  const { filterEntries } = await import('../web/memory.js');
  const http = await import('node:http');
  const s = setUp();
  const server = await startServer({ store: s.store, port: 0, company: s.company, memory: s.memory });
  const send = (method: string, pathname: string, token: string, body?: unknown) =>
    new Promise<{ status: number; text: string }>((done, fail) => {
      const headers = { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) };
      const req = http.request(new URL(pathname, server.url), { method, headers }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => done({ status: res.statusCode ?? 0, text }));
      });
      req.on('error', fail);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  try {
    const { token, adminToken } = server;
    assert.equal((await send('POST', '/api/memory/add', adminToken, { text: 'sneaky' })).status, 403);
    const added = await send('POST', '/api/memory/add', token, { text: 'We ship on Mondays' });
    assert.equal(added.status, 201);
    const id = JSON.parse(added.text).id;
    assert.equal((await send('POST', `/api/memory/${id}/edit`, token, { pinned: true })).status, 200);
    assert.equal(s.memory.get(id)!.pinned, true);
    assert.equal((await send('POST', '/api/memory/add', token, { text: 'password: hunter2hunter2' })).status, 409);

    const briefing = await send('POST', '/api/company/briefing', adminToken, { cwd: os.tmpdir() });
    assert.match(JSON.parse(briefing.text).text, /We ship on Mondays/);
    assert.match((await send('GET', '/api/memory/export', token)).text, /# AgentWatch shared memory/);
    assert.equal(filterEntries(s.memory.list(), 'mondays company').length, 1);
    assert.equal(filterEntries(s.memory.list(), 'tuesdays').length, 0);

    assert.equal((await send('POST', `/api/memory/${id}/delete`, token, {})).status, 200);
    assert.equal(s.memory.list().length, 0);
  } finally {
    await server.close();
  }
});
