import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { route } from '../relay/src/relay.ts';
import { DATA, GONE, OPEN, Room, roomFor, type RoomState, type Socket } from '../relay/src/tunnel.ts';

class FakeSocket implements Socket {
  sent: Uint8Array[] = [];
  closedWith?: number;
  private attachment: unknown = null;
  send(data: ArrayBuffer | string) {
    this.sent.push(new Uint8Array(data as ArrayBuffer));
  }
  close(code?: number) {
    this.closedWith = code;
  }
  serializeAttachment(value: unknown) {
    this.attachment = structuredClone(value);
  }
  deserializeAttachment() {
    return this.attachment;
  }
}

function fakeState(): RoomState & { drop(ws: Socket): void } {
  const sockets = new Map<Socket, string[]>();
  return {
    acceptWebSocket: (ws, tags) => void sockets.set(ws, tags),
    getWebSockets: (tag) => [...sockets].filter(([, tags]) => !tag || tags.includes(tag)).map(([ws]) => ws),
    getTags: (ws) => sockets.get(ws) ?? [],
    drop: (ws) => void sockets.delete(ws),
  };
}

const frame = (...parts: (number | string)[]) => {
  const out: number[] = [];
  for (const p of parts) {
    if (typeof p === 'string') out.push(...Buffer.from(p));
    else if (p > 255) out.push(...[24, 16, 8, 0].map((s) => (p >>> s) & 255));
    else out.push(p);
  }
  return new Uint8Array(out).buffer;
};
const u32 = (n: number) => [24, 16, 8, 0].map((s) => (n >>> s) & 255);

const key = crypto.randomBytes(32).toString('hex');

async function joined() {
  const name = await roomFor(key);
  const state = fakeState();
  const room = new Room(state);
  const computer = new FakeSocket();
  const admitted = await room.admit(name, 'computer', key);
  assert.ok('tags' in admitted);
  room.join(computer, admitted.tags);
  const phone = new FakeSocket();
  const p = await room.admit(name, 'phone', null);
  assert.ok('tags' in p && p.phone);
  room.join(phone, p.tags, p.phone);
  return { name, state, room, computer, phone, id: p.phone! };
}

test('the room is named by a hash of the key, and only the key opens it as the computer', async () => {
  const name = await roomFor(key);
  assert.equal(name, crypto.createHash('sha256').update(key).digest('hex').slice(0, 32));
  const room = new Room(fakeState());
  assert.deepEqual(await room.admit(name, 'computer', 'f'.repeat(64)), { status: 403, error: 'not this room’s computer' });
  assert.equal(((await room.admit(name, 'computer', null)) as { status: number }).status, 403);
  assert.equal(((await room.admit(name, 'phone', null)) as { status: number }).status, 404, 'no computer yet');
  assert.equal(((await room.admit(name, 'watcher', null)) as { status: number }).status, 400);
});

test('frames pass both ways, with the phone added on the way to the computer and taken off on the way back', async () => {
  const { room, computer, phone, id } = await joined();
  room.message(phone, frame(...u32(7), OPEN));
  room.message(phone, frame(...u32(7), DATA, 'hello'));
  assert.deepEqual([...computer.sent[0]!], [...u32(id), ...u32(7), OPEN]);
  assert.deepEqual([...computer.sent[1]!], [...u32(id), ...u32(7), DATA, ...Buffer.from('hello')]);

  room.message(computer, frame(...u32(id), ...u32(7), DATA, 'back'));
  assert.deepEqual([...phone.sent[0]!], [...u32(7), DATA, ...Buffer.from('back')]);

  // Text, runts and frames for phones that are not there are dropped.
  room.message(phone, 'hi');
  room.message(phone, frame(1, 2));
  room.message(computer, frame(...u32(id + 1), ...u32(7), DATA, 'x'));
  assert.equal(computer.sent.length, 2);
  assert.equal(phone.sent.length, 1);
});

test('the computer hears when a phone goes; phones are closed when the computer goes or reconnects', async () => {
  const { name, state, room, computer, phone, id } = await joined();
  room.closed(phone);
  state.drop(phone);
  assert.deepEqual([...computer.sent.at(-1)!], [...u32(id), 0, 0, 0, 0, GONE]);

  const other = new FakeSocket();
  const p = await room.admit(name, 'phone', null);
  room.join(other, (p as { tags: string[] }).tags, (p as { phone: number }).phone);
  const again = new FakeSocket();
  room.join(again, ['computer']);
  assert.equal(computer.closedWith, 4000);
  assert.equal(other.closedWith, 4001);
  // The replaced computer closing does not throw the phones out a second time.
  other.closedWith = undefined;
  room.closed(computer);
  assert.equal(other.closedWith, undefined);
  state.drop(computer);

  room.closed(again);
  state.drop(again);
  assert.equal(other.closedWith, 4004);
});

test('at most eight phones share a room', async () => {
  const { name, room } = await joined();
  for (let i = 1; i < 8; i++) {
    const p = (await room.admit(name, 'phone', null)) as { tags: string[]; phone: number };
    room.join(new FakeSocket(), p.tags, p.phone);
  }
  assert.equal(((await room.admit(name, 'phone', null)) as { status: number }).status, 429);
});

test('the worker sends /tunnel/<room> to that room and everything else to push', async () => {
  const seen: string[] = [];
  const env = {
    SERVICE_ACCOUNT: '',
    ROOMS: {
      idFromName: (name: string) => name,
      get: (id: unknown) => ({ fetch: async () => (seen.push(String(id)), new Response('room')) }),
    },
  };
  const name = await roomFor(key);
  assert.equal(await (await route(new Request(`https://relay.example/tunnel/${name}?role=phone`), env)).text(), 'room');
  assert.deepEqual(seen, [name]);
  assert.equal((await route(new Request('https://relay.example/tunnel/NOT-A-ROOM'), env)).status, 404);
  assert.equal((await route(new Request(`https://relay.example/tunnel/${name}`), { SERVICE_ACCOUNT: '' })).status, 503);
  assert.equal((await route(new Request('https://relay.example/'), env)).status, 405, 'push still answers');
});

test('with a team code, a computer or a push needs it; a phone needs only the room', async () => {
  const seen: string[] = [];
  const rooms = {
    idFromName: (name: string) => name,
    get: (id: unknown) => ({ fetch: async (req: Request) => (seen.push(`${id}:${new URL(req.url).searchParams.get('role')}`), new Response('room')) }),
  };
  const env = { SERVICE_ACCOUNT: '', ROOMS: rooms, TEAM_CODE: 'blue-fox-42' };
  const name = await roomFor(key);
  const tunnel = (query: string) => route(new Request(`https://relay.example/tunnel/${name}?${query}`), env);

  assert.equal((await tunnel('role=computer&key=x')).status, 403);
  assert.equal((await tunnel('role=computer&key=x&team=wrong')).status, 403);
  assert.equal((await tunnel('role=computer&key=x&team=blue-fox-4')).status, 403, 'a prefix is not enough');
  assert.equal((await tunnel('role=computer&key=x&team=blue-fox-42')).status, 200);
  assert.equal((await tunnel('role=phone')).status, 200, 'phones come in by the room name alone');
  assert.deepEqual(seen, [`${name}:computer`, `${name}:phone`]);

  const push = (headers: Record<string, string> = {}) =>
    route(new Request('https://relay.example/', { method: 'POST', headers, body: JSON.stringify({ token: 'push-id-relay-eeeeeeeeeeee' }) }), env);
  assert.equal((await push()).status, 403);
  assert.equal((await push({ 'X-Team-Code': 'blue-fox-42' })).status, 503, 'past the gate; the relay has no Firebase key in this test');

  const check = (code: string) => route(new Request(`https://relay.example/team?code=${code}`), env);
  assert.equal((await check('blue-fox-42')).status, 204);
  assert.equal((await check('nope')).status, 403);
  // Without a team code on the relay, everyone is let in, as before.
  assert.equal((await route(new Request(`https://relay.example/tunnel/${name}?role=computer&key=x`), { ...env, TEAM_CODE: undefined })).status, 200);
});
