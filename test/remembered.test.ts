import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { reply } from '../src/adapters/text.ts';
import { Remembered } from '../src/core/remembered.ts';
import { Store } from '../src/core/store.ts';
import { emptyTokens, type Agent } from '../src/core/types.ts';
import { startServer } from '../src/server.ts';
// @ts-expect-error plain JavaScript served to the browser
import { speakable } from '../web/voice.js';

const agent = (id: string, extra: Partial<Agent> = {}): Agent => ({
  id,
  source: 'claude',
  status: 'finished',
  title: 'Fix the tests',
  lastEventAt: '2026-01-01T10:00:00.000Z',
  tokens: emptyTokens(),
  ...extra,
});

function tempFile(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-remembered-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'agents.json');
}

test('names stick to an agent, survive updates and a restart, and clear when empty', (t) => {
  const file = tempFile(t);
  const store = new Store();
  store.upsert(agent('a'));
  new Remembered(store, file).setName('a', '  Reviewer   Bob ');
  assert.equal(store.get('a')?.name, 'Reviewer Bob');
  store.upsert(agent('a', { title: 'Something else' }));
  assert.equal(store.get('a')?.name, 'Reviewer Bob');

  const again = new Store();
  const remembered = new Remembered(again, file);
  again.upsert(agent('a'));
  assert.equal(again.get('a')?.name, 'Reviewer Bob');
  remembered.setName('a', '');
  assert.equal(again.get('a')?.name, undefined);
});

test('a removed agent stays gone, with its subagents, until it is active again', (t) => {
  const file = tempFile(t);
  const store = new Store();
  store.upsert(agent('parent'));
  store.upsert(agent('child', { parentId: 'parent' }));
  store.upsert(agent('other'));
  const gone: string[] = [];
  store.on('removed', (id) => gone.push(id));
  assert.deepEqual(new Remembered(store, file).remove('parent'), ['parent', 'child']);
  assert.deepEqual(gone, ['parent', 'child']);
  assert.deepEqual(store.list().map((a) => a.id), ['other']);

  // The adapters report it again on every scan, and after a restart.
  const again = new Store();
  new Remembered(again, file);
  const removedAt = Date.parse(store.allDismissed().parent!);
  again.upsert(agent('parent', { lastEventAt: new Date(removedAt + 5_000).toISOString() }));
  assert.equal(again.get('parent'), undefined, 'a last line written while stopping does not bring it back');
  again.upsert(agent('parent', { status: 'running', lastEventAt: new Date(removedAt + 120_000).toISOString() }));
  assert.equal(again.get('parent')?.status, 'running');
});

test('the page can name and remove agents', async (t) => {
  const store = new Store();
  store.upsert(agent('claude:1'));
  const server = await startServer({ store, port: 0 });
  t.after(() => server.close());
  const post = (p: string, body: unknown) =>
    fetch(server.url + p, { method: 'POST', headers: { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const named = await post('api/agents/claude%3A1/name', { name: 'Ana' });
  assert.deepEqual(await named.json(), { name: 'Ana' });
  assert.equal((await post('api/agents/claude%3A1/name', { name: 3 })).status, 400);
  const removed = await post('api/agents/claude%3A1/remove', {});
  assert.deepEqual(await removed.json(), { removed: ['claude:1'] });
  assert.equal(store.get('claude:1'), undefined);
  assert.equal((await post('api/agents/claude%3A1/remove', {})).status, 404);
});

test('long replies keep their whole text for reading aloud', () => {
  assert.deepEqual(reply('Short one.'), { kind: 'assistant', summary: 'Short one.' });
  const long = reply('word '.repeat(100));
  assert.ok(long.summary.endsWith('…'));
  assert.equal(long.text, 'word '.repeat(100).trim());
});

test('replies are read as words, without markdown or code', () => {
  assert.equal(speakable('## Done\n- Fixed **`login`**, see [the PR](https://x)\n```js\nx()\n```'), 'Done Fixed login, see the PR (code)');
});
