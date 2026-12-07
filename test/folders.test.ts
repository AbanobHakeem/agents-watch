import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { listFolders } from '../src/platform/folders.ts';
import { startServer } from '../src/server.ts';

test('lists folders only, hidden ones on request', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-folders-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['beta', 'Alpha', '.secret']) fs.mkdirSync(path.join(dir, name));
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
  const list = await listFolders(dir);
  assert.deepEqual(list.folders, ['Alpha', 'beta']);
  assert.equal(list.parent, path.dirname(dir));
  assert.deepEqual((await listFolders(dir, true)).folders, ['.secret', 'Alpha', 'beta']);
  assert.equal((await listFolders(null)).path, os.homedir());
  await assert.rejects(listFolders(path.join(dir, 'missing')));
});

test('the folder list needs the page token', async (t) => {
  const server = await startServer({ store: new Store(), port: 0 });
  t.after(() => server.close());
  const url = `${server.url}api/folders?path=${encodeURIComponent(os.tmpdir())}`;
  assert.equal((await fetch(url)).status, 401);
  const ok = await fetch(url, { headers: { Authorization: `Bearer ${server.token}` } });
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { path: string }).path, path.resolve(os.tmpdir()));
});
