import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Approvals } from '../src/core/approvals.ts';
import { Store } from '../src/core/store.ts';
import { PhoneAccess } from '../src/platform/phone-access.ts';
import { startServer, type RunningServer } from '../src/server.ts';

let dir: string;
let access: PhoneAccess;
let server: RunningServer;

before(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'aw-access-'));
  // Loopback only and a free port, so the test needs no network and cannot clash with a real one.
  access = new PhoneAccess({ dataDir: dir, port: 0, count: () => 0, address: '127.0.0.1', env: { AW_TUNNEL: 'off' } });
  server = await startServer({
    store: new Store(),
    port: 0,
    approvals: new Approvals(),
    phoneControl: { enable: () => access.enable(), disable: async () => access.disable(), suspend: () => access.close() },
  });
});

after(async () => {
  access.close();
  await server.close();
  await fsp.rm(dir, { recursive: true, force: true });
});

const page = (pathname: string, method = 'GET', auth = server.token) =>
  fetch(new URL(pathname, server.url), {
    method,
    headers: { Authorization: `Bearer ${auth}`, ...(method === 'POST' && { 'Content-Type': 'application/json' }) },
    body: method === 'POST' ? '{}' : undefined,
  });

test('phone access starts off, and the page is told it can be turned on', async () => {
  assert.equal(server.phoneUrl, undefined);
  assert.equal(access.remembered, false);
  assert.deepEqual(await (await page('/api/phone')).json(), { canEnable: true });
  assert.equal((await page('/api/phone/pair', 'POST')).status, 409, 'nothing to pair with yet');
});

test('turning it on listens at once and is remembered; turning it off stops listening and forgets', async () => {
  assert.equal((await page('/api/phone/enable', 'POST', server.adminToken)).status, 403, 'only the page may');
  const enabled = await page('/api/phone/enable', 'POST');
  assert.equal(enabled.status, 200, await enabled.clone().text());
  assert.match(server.phoneUrl ?? '', /^https:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'phone.json'), 'utf8')).on, true);
  assert.equal(access.remembered, true);
  const info = (await (await page('/api/phone')).json()) as any;
  assert.equal(info.url, server.phoneUrl);
  assert.equal((await page('/api/phone/pair', 'POST')).status, 200);

  const url = server.phoneUrl!;
  assert.equal((await page('/api/phone/enable', 'POST')).status, 200, 'turning on twice changes nothing');
  assert.equal(server.phoneUrl, url);

  assert.equal((await page('/api/phone/disable', 'POST')).status, 200);
  assert.equal(server.phoneUrl, undefined);
  assert.equal(access.remembered, false);
  await assert.rejects(fetch(url), 'the port is closed');
  assert.deepEqual(await (await page('/api/phone')).json(), { canEnable: true });
});

test('a certificate made on one network is kept on another, so phones stay paired', async () => {
  const { certificateFor } = await import('../src/platform/certificate.ts');
  const other = await fsp.mkdtemp(path.join(os.tmpdir(), 'aw-cert-'));
  const first = certificateFor('192.168.1.20', other);
  assert.equal(certificateFor('10.0.0.5', other).fingerprint, first.fingerprint);
  assert.equal(certificateFor('127.0.0.1', other).fingerprint, first.fingerprint);
  await fsp.rm(other, { recursive: true, force: true });
});

test('without a relay or a private network there is nothing to listen on, and it says so', async () => {
  const lonely = new PhoneAccess({ dataDir: dir, port: 0, count: () => 0, env: { AW_TUNNEL: 'off' } });
  const { phoneAddresses } = await import('../src/platform/network.ts');
  if (phoneAddresses().length === 1) return; // this machine has one network: it would pick that
  await assert.rejects(lonely.enable(), /private network/);
  assert.equal(lonely.remembered, false);
  // With a relay it listens on this computer alone and the relay carries the phone in.
  const relayed = new PhoneAccess({ dataDir: dir, port: 0, count: () => 0, relay: 'https://relay.example/', env: { AW_TUNNEL: 'on' } });
  const options = await relayed.enable();
  assert.ok(options.tunnel);
  relayed.close();
  relayed.disable();
});

test('the team code is kept for next time, comes before nothing else, and a new one replaces it', async () => {
  const where = await fsp.mkdtemp(path.join(os.tmpdir(), 'aw-team-'));
  const make = (env: NodeJS.ProcessEnv = { AW_TUNNEL: 'off' }) =>
    new PhoneAccess({ dataDir: where, port: 0, count: () => 0, address: '127.0.0.1', env });
  const first = make();
  assert.equal(first.team, undefined);
  await first.enable('blue-fox-42');
  assert.equal(first.team, 'blue-fox-42');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(where, 'phone.json')).mode & 0o777, 0o600);
  first.disable();
  assert.equal(make().team, 'blue-fox-42', 'turning it off keeps the code');
  await first.enable();
  assert.equal(first.team, 'blue-fox-42', 'turning it on again without typing it keeps it');
  await first.enable('green-owl-7');
  assert.equal(make().team, 'green-owl-7');
  assert.equal(make({ AW_TUNNEL: 'off', AW_TEAM_CODE: 'from-env' }).team, 'from-env');
  first.disable();
  await fsp.rm(where, { recursive: true, force: true });
});
