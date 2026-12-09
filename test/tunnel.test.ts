import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Duplex } from 'node:stream';
import { after, before, test } from 'node:test';
import tls from 'node:tls';
import { Approvals } from '../src/core/approvals.ts';
import { Devices } from '../src/core/devices.ts';
import { Store } from '../src/core/store.ts';
import { certificateFor, type Certificate } from '../src/platform/certificate.ts';
import { DATA, END, GONE, OPEN, Tunnel, roomFor, tunnelBase, tunnelKey } from '../src/platform/tunnel.ts';
import { startServer, type RunningServer } from '../src/server.ts';

/** Stands in for the relay's end of the computer's WebSocket. */
class FakeRelay {
  binaryType = '';
  readyState = 0;
  url = '';
  sent: Uint8Array[] = [];
  private listeners = new Map<string, ((event: any) => void)[]>();
  onFrame?: (phone: number, stream: number, kind: number, data: Buffer) => void;
  send(data: Uint8Array | string) {
    if (typeof data === 'string') return;
    this.sent.push(data);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    this.onFrame?.(view.getUint32(0), view.getUint32(4), data[8]!, Buffer.from(data.subarray(9)));
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', {});
  }
  addEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, event: object) {
    for (const l of this.listeners.get(type) ?? []) l(event);
  }
  open() {
    this.readyState = 1;
    this.emit('open', {});
  }
  /** A frame from a phone, as the relay passes it on. */
  fromPhone(phone: number, stream: number, kind: number, data: Uint8Array = new Uint8Array()) {
    const out = new Uint8Array(9 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, phone);
    view.setUint32(4, stream);
    out[8] = kind;
    out.set(data, 9);
    this.emit('message', { data: out.buffer });
  }
}

/** A phone's stream through the fake relay, as a socket that TLS can run over. */
function phoneStream(relay: FakeRelay, phone: number, stream: number): Duplex {
  const duplex = new Duplex({
    read() {},
    write(chunk: Buffer, _enc, done) {
      relay.fromPhone(phone, stream, DATA, chunk);
      done();
    },
    final(done) {
      relay.fromPhone(phone, stream, END);
      done();
    },
  });
  const previous = relay.onFrame;
  relay.onFrame = (p, s, kind, data) => {
    if (p !== phone || s !== stream) return previous?.(p, s, kind, data);
    if (kind === DATA) duplex.push(data);
    if (kind === END) duplex.push(null);
  };
  relay.fromPhone(phone, stream, OPEN);
  return duplex;
}

let dir: string;
let certificate: Certificate;
let server: RunningServer;
let devices: Devices;
let relay: FakeRelay;
let tunnel: Tunnel;
const key = 'a'.repeat(64);
const target = { host: '127.0.0.1', port: 0 };

before(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'aw-tunnel-'));
  certificate = certificateFor('127.0.0.1', dir);
  devices = new Devices();
  tunnel = new Tunnel({
    base: 'wss://relay.example',
    key,
    target,
    makeSocket: (url) => {
      relay = new FakeRelay();
      relay.url = url;
      return relay;
    },
  });
  server = await startServer({
    store: new Store(),
    port: 0,
    approvals: new Approvals(),
    phone: { host: '127.0.0.1', port: 0, certificate, devices, tunnel: { room: tunnel.room, relay: 'relay.example', state: () => tunnel.state } },
    pushRelay: 'https://relay.example/',
  });
  target.port = Number(new URL(server.phoneUrl!).port);
  tunnel.start();
  relay.open();
});

after(async () => {
  tunnel.stop();
  await server.close();
  await fsp.rm(dir, { recursive: true, force: true });
});

/** A request from the phone app's WebView, through the tunnel, trusting only our certificate. */
function throughTunnel(stream: number, pathname: string, auth: string, host = '127.0.0.1:7319') {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    // Plain http over our own TLS socket: https would add a second TLS layer.
    const req = http.request(
      {
        host: '127.0.0.1',
        path: pathname,
        headers: { Host: host, Authorization: `Bearer ${auth}` },
        createConnection: () =>
          tls.connect({ socket: phoneStream(relay, 7, stream), ca: certificate.cert, checkServerIdentity: () => undefined }),
      },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode!, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('the key is made once, kept private, and names the room the relay checks', async () => {
  const keyDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'aw-key-'));
  const first = tunnelKey(keyDir);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(tunnelKey(keyDir), first);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(keyDir, 'tunnel.json')).mode & 0o777, 0o600);
  assert.equal(roomFor(first).length, 32);
  assert.equal(tunnelBase('https://relay.example/wake'), 'wss://relay.example');
  assert.equal(tunnelBase('http://localhost:8787/'), 'ws://localhost:8787');
  await fsp.rm(keyDir, { recursive: true, force: true });
});

test('the computer opens its room with the key', () => {
  assert.equal(relay.url, `wss://relay.example/tunnel/${roomFor(key)}?role=computer&key=${key}`);
  assert.equal(tunnel.state, 'connected');
});

test('a paired phone reaches the page through the tunnel, end to end encrypted, under its own address', async () => {
  const { code } = devices.startPairing();
  const token = devices.redeem(code, 'Pixel')!;
  const res = await throughTunnel(1, '/api/attention', token);
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(Object.keys(JSON.parse(res.body)).sort(), ['needsYou', 'yourTurn']);
  // Nothing the relay saw was readable.
  const seen = Buffer.concat(relay.sent.map((f) => Buffer.from(f)));
  assert.ok(!seen.includes('needsYou') && !seen.includes(token));

  assert.equal((await throughTunnel(2, '/api/attention', 'wrong')).status, 401, 'still needs its own token');
  assert.equal((await throughTunnel(3, '/api/attention', token, 'evil.example')).status, 421, 'other names are refused');
});

test('the pairing code carries the room, and the page shows the tunnel', async () => {
  const made = (await (await fetch(new URL('api/phone/pair', server.url), { method: 'POST', headers: { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json' }, body: '{}' })).json()) as any;
  const params = new URLSearchParams(new URL(made.link).hash.slice(1));
  assert.equal(params.get('room'), roomFor(key));
  assert.equal(params.get('relay'), 'relay.example');
  const phone = (await (await fetch(new URL('api/phone', server.url), { headers: { Authorization: `Bearer ${server.token}` } })).json()) as any;
  assert.equal(phone.tunnel, 'connected');
});

test('streams close when their phone goes, and all close when the relay drops; then it reconnects', async () => {
  const before = relay;
  relay.fromPhone(9, 1, OPEN);
  relay.fromPhone(9, 2, OPEN);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(tunnel.open, 2);
  relay.fromPhone(9, 0, GONE);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(tunnel.open, 0);

  // Data for a stream this end does not know: the phone is told to stop.
  relay.sent = [];
  relay.fromPhone(9, 5, DATA, Buffer.from('x'));
  assert.equal(relay.sent.at(-1)![8], END);

  relay.fromPhone(9, 3, OPEN);
  relay.close();
  assert.equal(tunnel.open, 0);
  assert.equal(tunnel.state, 'offline');
  await new Promise((r) => setTimeout(r, 1400));
  assert.notEqual(relay, before, 'made a new connection');
});

test('a computer says so when the relay does not accept its team code', async () => {
  const asked: string[] = [];
  let socket!: FakeRelay;
  const refused = new Tunnel({
    base: 'wss://relay.example',
    key,
    team: 'wrong code',
    target,
    makeSocket: (url) => {
      socket = new FakeRelay();
      socket.url = url;
      return socket;
    },
    check: (async (url: string) => (asked.push(String(url)), new Response('{}', { status: 403 }))) as typeof fetch,
  });
  refused.start();
  assert.match(socket.url, /&team=wrong%20code$/);
  socket.close(); // the relay refused: the socket never opened
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(asked, ['https://relay.example/team?code=wrong%20code']);
  assert.equal(refused.state, 'refused');
  refused.stop();

  // A relay that is merely unreachable is not a refusal.
  const down = new Tunnel({
    base: 'wss://relay.example',
    key,
    team: 'x',
    target,
    makeSocket: () => (socket = new FakeRelay()),
    check: (async () => {
      throw new Error('offline');
    }) as typeof fetch,
  });
  down.start();
  socket.close();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(down.state, 'offline');
  down.stop();
});

test('a handshake that fails with only an error, as Node reports it, is retried', async () => {
  const made: FakeRelay[] = [];
  const t = new Tunnel({
    base: 'wss://relay.example',
    key,
    target,
    makeSocket: () => {
      made.push(new FakeRelay());
      return made.at(-1)!;
    },
    check: (async () => new Response('{}', { status: 204 })) as typeof fetch,
  });
  t.start();
  made[0]!.emit('error', {}); // no close follows
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(t.state, 'offline');
  await new Promise((r) => setTimeout(r, 1400));
  assert.equal(made.length, 2, 'tried again');
  t.stop();
});
