import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Approvals } from '../src/core/approvals.ts';
import { Devices } from '../src/core/devices.ts';
import { Store } from '../src/core/store.ts';
import { Terminals } from '../src/core/terminals.ts';
import { emptyTokens } from '../src/core/types.ts';
import { certificateFor, type Certificate } from '../src/platform/certificate.ts';
import { choosePhoneAddress, isPrivateAddress, phoneAddresses } from '../src/platform/network.ts';
import type { Pty } from '../src/platform/pty.ts';
import { startServer, type RunningServer } from '../src/server.ts';

test('only private addresses are offered, never public ones or containers', () => {
  for (const a of ['192.168.1.20', '10.0.0.2', '172.16.0.1', '100.101.102.103']) assert.equal(isPrivateAddress(a), true, a);
  for (const a of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '127.0.0.1', '0.0.0.0', '192.168.1', 'host']) {
    assert.equal(isPrivateAddress(a), false, a);
  }
  const net = (address: string, internal = false) => [{ address, family: 'IPv4' as const, internal } as os.NetworkInterfaceInfo];
  const found = phoneAddresses({ lo: net('127.0.0.1', true), docker0: net('172.17.0.1'), wlan0: net('192.168.1.20') });
  assert.deepEqual(found, ['192.168.1.20']);
  assert.equal(choosePhoneAddress(undefined, found), '192.168.1.20');
  assert.throws(() => choosePhoneAddress('203.0.113.5', found), /not a private/);
  assert.throws(() => choosePhoneAddress('0.0.0.0', found), /not a private/);
  assert.throws(() => choosePhoneAddress(undefined, ['10.0.0.1', '10.0.0.2']), /several/);
  assert.throws(() => choosePhoneAddress(undefined, []), /no private network/);
  // With Tailscale on, its address is chosen: it works away from home too.
  assert.equal(choosePhoneAddress(undefined, ['192.168.1.20', '100.101.102.103']), '100.101.102.103');
  assert.equal(choosePhoneAddress('192.168.1.20', ['192.168.1.20', '100.101.102.103']), '192.168.1.20');
});

test('a pairing code works once, for a short time, and a removed phone stays removed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-devices-'));
  const file = path.join(dir, 'devices.json');
  let now = 1_000_000;
  const devices = new Devices(file, () => now);

  const { code } = devices.startPairing();
  assert.equal(devices.redeem('wrong', 'x'), undefined);
  const token = devices.redeem(code, '<b>iPhone</b>')!;
  assert.equal(devices.redeem(code, 'again'), undefined);
  assert.equal(devices.list()[0]!.name, 'biPhoneb');
  assert.ok(!(await fs.readFile(file, 'utf8')).includes(token), 'the token itself is not stored');
  assert.ok(new Devices(file).verify(token));

  const late = devices.startPairing().code;
  now += 6 * 60_000;
  assert.equal(devices.redeem(late, 'x'), undefined);

  const guessed = devices.startPairing().code;
  for (let i = 0; i < 10; i++) devices.redeem('guess', 'x');
  assert.equal(devices.redeem(guessed, 'x'), undefined);

  assert.equal(devices.revoke(devices.list()[0]!.id), true);
  assert.equal(devices.verify(token), undefined);
  assert.equal(new Devices(file).verify(token), undefined);
  await fs.rm(dir, { recursive: true, force: true });
});

let dir: string;
let certificate: Certificate;
let server: RunningServer;
let devices: Devices;
let token: string;
const approvals = new Approvals();
const typed: string[] = [];
const store = new Store();

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-phone-'));
  certificate = certificateFor('127.0.0.1', dir);
  devices = new Devices();
  const fake: Pty = { pid: 1, write: (d) => void typed.push(d), resize() {}, kill() {}, onData() {}, onExit() {} };
  const terminals = new Terminals(store, () => fake, approvals);
  const terminal = terminals.start({ command: 'bash', cwd: dir });
  store.upsert({ id: 'mine', source: 'unknown', status: 'waiting', tokens: emptyTokens(), terminalId: terminal.id });
  server = await startServer({ store, port: 0, terminals, approvals, phone: { host: '127.0.0.1', port: 0, certificate, devices }, pushRelay: 'https://relay.example/wake' });
});

after(async () => {
  await server.close();
  await fs.rm(dir, { recursive: true, force: true });
});

/** A request to the phone listener, trusting only our certificate. */
function phone(method: string, pathname: string, { auth = '', body, headers = {} }: { auth?: string; body?: object; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; data: any }>((resolve, reject) => {
    const req = https.request(
      new URL(pathname, server.phoneUrl),
      {
        method,
        ca: certificate.cert,
        // A made-up Host header would otherwise be checked against the certificate by this client.
        ...(headers.Host && { checkServerIdentity: () => undefined }),
        headers: {
          ...(auth && { Authorization: `Bearer ${auth}` }),
          ...(body && { 'Content-Type': 'application/json' }),
          ...headers,
        },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, data: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text }));
      },
    );
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}

const local = (method: string, pathname: string, auth: string, body?: object) =>
  fetch(new URL(pathname, server.url), {
    method,
    headers: { Authorization: `Bearer ${auth}`, ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });

test('pairing is started from the page only, and the phone gets its own token', async () => {
  assert.equal((await local('POST', 'api/phone/pair', server.adminToken, {})).status, 403);
  assert.equal((await local('GET', 'api/phone', server.adminToken)).status, 403);
  const made = (await (await local('POST', 'api/phone/pair', server.token, {})).json()) as any;
  assert.ok(made.link.startsWith(`${server.phoneUrl}#pair=`));
  assert.equal(made.rows.length, made.rows[0].length);

  // The app pins the certificate from the link, so it must be this server's.
  const params = new URLSearchParams(made.link.split('#')[1]);
  const code = params.get('pair');
  assert.equal(params.get('fp'), (await (await local('GET', 'api/phone', server.token)).json() as any).fingerprint);
  assert.equal((await phone('POST', '/api/pair', { body: { code: 'nope', name: 'x' } })).status, 401);
  const paired = await phone('POST', '/api/pair', { body: { code, name: 'Android' } });
  assert.equal(paired.status, 201);
  token = paired.data.token;
  assert.equal((await phone('GET', '/api/agents', { auth: token })).status, 200);
  // The phone app's notifications read how many agents need you.
  const attention = await phone('GET', '/api/attention', { auth: token });
  assert.equal(attention.status, 200);
  assert.deepEqual(Object.keys(attention.data), ['needsYou', 'yourTurn']);
});

test('the phone app hands over its push ID, and only a paired phone can', async () => {
  const id = 'fcm:APA91b-push-id_0123456789';
  assert.equal((await phone('POST', '/api/push', { body: { token: id } })).status, 401);
  assert.deepEqual(await phone('POST', '/api/push', { auth: token, body: { token: id } }), { status: 200, data: { push: true } });
  assert.equal((await phone('POST', '/api/push', { auth: token, body: { token: 'no' } })).status, 400);
  assert.equal((await local('POST', 'api/push', server.token, { token: id })).status, 404);
});

test('the two sides do not accept each other’s tokens, or other hosts and origins', async () => {
  for (const auth of [server.token, server.adminToken, 'junk', '']) {
    assert.equal((await phone('GET', '/api/agents', { auth })).status, 401);
  }
  assert.equal((await local('GET', 'api/agents', token)).status, 401);
  assert.equal((await phone('GET', '/api/agents', { auth: token, headers: { Host: 'evil.example' } })).status, 421);
  assert.equal((await phone('GET', '/api/agents', { auth: token, headers: { Origin: 'https://evil.example' } })).status, 403);
});

test('a phone cannot start agents, use terminals, pair others or reach the hook', async () => {
  for (const [method, pathname] of [
    ['POST', '/api/terminals'],
    ['GET', '/api/terminals'],
    ['POST', '/api/terminals/abcd/input'],
    ['GET', '/api/terminals/abcd/stream'],
    ['POST', '/api/phone/pair'],
    ['POST', '/api/phone/revoke'],
    ['GET', '/api/phone'],
    ['POST', '/api/hook'],
  ] as const) {
    const res = await phone(method, pathname, { auth: token, body: method === 'POST' ? { command: 'claude', cwd: '/' } : undefined });
    assert.equal(res.status, 403, `${method} ${pathname}`);
  }
});

test('a phone can answer requests and send messages, but not shell or slash commands', async () => {
  let decided: string | undefined;
  const id = approvals.add({ agentId: 'other', summary: 's', detail: 'd', canApprove: true, canDeny: true }, (d) => (decided = d));
  assert.equal((await phone('POST', `/api/approvals/${id}`, { auth: token, body: { decision: 'allow' } })).status, 200);
  assert.equal(decided, 'allow');

  for (const text of ['!rm -rf /', '  /permissions', '\u0001!ls', '\u001b/clear']) {
    assert.equal((await phone('POST', '/api/agents/mine/message', { auth: token, body: { text } })).status, 403, JSON.stringify(text));
  }
  assert.deepEqual(typed, []);
  assert.equal((await phone('POST', '/api/agents/mine/message', { auth: token, body: { text: 'run the tests' } })).status, 200);
  assert.equal(typed[0], 'run the tests');
});

test('removing a phone cuts its open stream at once', async () => {
  const closed = new Promise<void>((resolve) => {
    const req = https.request(new URL(`/api/stream?token=${token}`, server.phoneUrl), { ca: certificate.cert }, (res) => {
      res.once('data', () => void local('POST', 'api/phone/revoke', server.token, { id: devices.list()[0]!.id }));
      res.on('data', () => {});
      res.on('error', () => {});
      res.on('close', resolve);
    });
    req.on('error', () => {});
    req.end();
  });
  await closed;
  assert.equal((await phone('GET', '/api/agents', { auth: token })).status, 401);
});
