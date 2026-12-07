import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { appBrowser, desktopEntry, installLauncher, launcherFiles, uninstallLauncher } from '../src/platform/window.ts';
import { startServer } from '../src/server.ts';

test('the window link works once and leads to the page with its token', async (t) => {
  const server = await startServer({ store: new Store(), port: 0 });
  t.after(() => server.close());
  const link = server.windowLink();
  assert.ok(link.startsWith(server.url + 'open/'));
  const first = await fetch(link, { redirect: 'manual' });
  assert.equal(first.status, 303);
  assert.equal(first.headers.get('location'), `/#token=${server.token}`);
  assert.equal((await fetch(link, { redirect: 'manual' })).status, 410);
  assert.equal((await fetch(server.url + 'open/' + 'ab'.repeat(24), { redirect: 'manual' })).status, 410);
});

test('only the aw command can ask for a window, and never sees its link', async (t) => {
  const opened: string[] = [];
  const server = await startServer({ store: new Store(), port: 0, openWindow: (link) => opened.push(link) });
  t.after(() => server.close());
  const post = (token: string) => fetch(server.url + 'api/window', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal((await post(server.token)).status, 403);
  assert.equal(opened.length, 0);
  const ok = await post(server.adminToken);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), {});
  assert.equal(opened.length, 1);
  assert.equal((await fetch(opened[0]!, { redirect: 'manual' })).status, 303);
});

test('finds an app-mode browser on the path, or the one named', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-browser-'));
  try {
    assert.equal(appBrowser('linux', { PATH: dir }), undefined);
    const chromium = path.join(dir, 'chromium');
    fs.writeFileSync(chromium, '', { mode: 0o755 });
    assert.equal(appBrowser('linux', { PATH: dir }), chromium);
    assert.equal(appBrowser('linux', { PATH: dir, AW_BROWSER: '/opt/x' }), '/opt/x');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the app menu entry starts aw app, and installs and uninstalls cleanly', () => {
  const entry = desktopEntry('/usr/bin/node', '/home/a b/aw.js');
  assert.match(entry, /^Exec="\/usr\/bin\/node" "\/home\/a b\/aw.js" app$/m);
  assert.match(entry, /^Icon=agentwatch$/m);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-launcher-'));
  try {
    const env = { XDG_DATA_HOME: home };
    const files = launcherFiles(env);
    installLauncher(env);
    assert.ok(fs.existsSync(files.icon));
    assert.match(fs.readFileSync(files.entry, 'utf8'), /Name=AgentWatch/);
    uninstallLauncher(env);
    assert.ok(!fs.existsSync(files.entry) && !fs.existsSync(files.icon));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
