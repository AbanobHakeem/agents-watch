import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Devices } from '../src/core/devices.ts';
import { PushNotifier, pushRelay } from '../src/platform/push.ts';

async function pairedDevices() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-push-'));
  const file = path.join(dir, 'devices.json');
  const devices = new Devices(file);
  const pair = (name: string) => {
    devices.redeem(devices.startPairing().code, name);
    return devices.list().at(-1)!.id;
  };
  return { devices, file, pair };
}

test('the relay is on unless turned off, and can be replaced', () => {
  assert.equal(pushRelay({ AW_PUSH_URL: 'https://relay.example/wake' }), 'https://relay.example/wake');
  assert.equal(pushRelay({ AW_PUSH_URL: 'https://relay.example/wake', AW_PUSH: 'off' }), undefined);
});

test('a phone keeps its push ID, a new pairing takes it over, and it survives a restart', async () => {
  const { devices, file, pair } = await pairedDevices();
  const one = pair('One');
  const two = pair('Two');
  devices.setPushToken(one, 'push-id-aaaaaaaaaaaaaaaaaaaa');
  assert.deepEqual(devices.pushTokens(), ['push-id-aaaaaaaaaaaaaaaaaaaa']);
  devices.setPushToken(two, 'push-id-aaaaaaaaaaaaaaaaaaaa');
  assert.deepEqual(devices.pushTokens(), ['push-id-aaaaaaaaaaaaaaaaaaaa']);
  assert.deepEqual(new Devices(file).pushTokens(), ['push-id-aaaaaaaaaaaaaaaaaaaa']);
  // The list the page shows never includes it.
  assert.ok(devices.list().every((d) => !('pushToken' in d)));
  devices.revoke(two);
  assert.deepEqual(devices.pushTokens(), []);
});

test('phones are woken only when more agents need you, and forgotten IDs are dropped', async () => {
  const { devices, pair } = await pairedDevices();
  devices.setPushToken(pair('A'), 'push-id-aaaaaaaaaaaaaaaaaaaa');
  devices.setPushToken(pair('B'), 'push-id-bbbbbbbbbbbbbbbbbbbb');
  let needsYou = 0;
  const sent: { url: string; body: unknown }[] = [];
  const notifier = new PushNotifier(devices, 'https://relay.example/wake', () => needsYou, async (url, init) => {
    const body = JSON.parse(String(init.body));
    sent.push({ url, body });
    return { status: body.token === 'push-id-bbbbbbbbbbbbbbbbbbbb' ? 410 : 200 };
  }, 0);

  await notifier.check();
  assert.equal(sent.length, 0);
  needsYou = 1;
  await notifier.check();
  // Only the push ID goes out: nothing about the agents.
  assert.deepEqual(sent.map((s) => s.body), [{ token: 'push-id-aaaaaaaaaaaaaaaaaaaa' }, { token: 'push-id-bbbbbbbbbbbbbbbbbbbb' }]);
  assert.equal(sent[0]!.url, 'https://relay.example/wake');
  assert.deepEqual(devices.pushTokens(), ['push-id-aaaaaaaaaaaaaaaaaaaa']);

  sent.length = 0;
  await notifier.check(); // still 1
  needsYou = 0;
  await notifier.check();
  assert.equal(sent.length, 0);
  needsYou = 2;
  await notifier.check();
  assert.equal(sent.length, 1);
});

test('no internet does not break anything', async () => {
  const { devices, pair } = await pairedDevices();
  devices.setPushToken(pair('A'), 'push-id-aaaaaaaaaaaaaaaaaaaa');
  let needsYou = 1;
  const notifier = new PushNotifier(devices, 'https://relay.example/wake', () => needsYou, async () => {
    throw new Error('offline');
  }, 0);
  await notifier.check();
  assert.deepEqual(devices.pushTokens(), ['push-id-aaaaaaaaaaaaaaaaaaaa']);
});
