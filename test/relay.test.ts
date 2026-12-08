import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { handle } from '../relay/src/relay.ts';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const env = {
  SERVICE_ACCOUNT: JSON.stringify({
    project_id: 'demo-project',
    client_email: 'relay@demo-project.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }),
};

function fakeGoogle(fcmStatus = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const send = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.startsWith('https://oauth2.googleapis.com/')) {
      return new Response(JSON.stringify({ access_token: 'access-1', expires_in: 3600 }));
    }
    return new Response('{}', { status: fcmStatus });
  }) as typeof fetch;
  return { calls, send };
}

const post = (body: unknown) => new Request('https://relay.example/', { method: 'POST', body: JSON.stringify(body) });

test('the relay signs in as the service account and sends a push that says nothing else', async () => {
  const google = fakeGoogle();
  const res = await handle(post({ token: 'push-id-relay-aaaaaaaaaaaa' }), env, google.send, 1_000_000);
  assert.equal(res.status, 200);

  const [signIn, push] = google.calls;
  const assertion = new URLSearchParams(String(signIn!.init.body)).get('assertion')!;
  const [header, claims, signature] = assertion.split('.');
  assert.ok(crypto.verify('sha256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature!, 'base64url')));
  const claim = JSON.parse(Buffer.from(claims!, 'base64url').toString());
  assert.equal(claim.iss, 'relay@demo-project.iam.gserviceaccount.com');
  assert.equal(claim.scope, 'https://www.googleapis.com/auth/firebase.messaging');

  assert.equal(push!.url, 'https://fcm.googleapis.com/v1/projects/demo-project/messages:send');
  assert.equal((push!.init.headers as Record<string, string>).Authorization, 'Bearer access-1');
  assert.deepEqual(JSON.parse(String(push!.init.body)).message, {
    token: 'push-id-relay-aaaaaaaaaaaa',
    data: { kind: 'needs-you' },
    android: { priority: 'HIGH', ttl: '600s', collapse_key: 'needs-you' },
  });
});

test('the relay keeps its access token, will not flood a phone, and says when to forget an ID', async () => {
  const google = fakeGoogle();
  assert.equal((await handle(post({ token: 'push-id-relay-bbbbbbbbbbbb' }), env, google.send, 1_000_000)).status, 200);
  assert.equal((await handle(post({ token: 'push-id-relay-bbbbbbbbbbbb' }), env, google.send, 1_005_000)).status, 429);
  assert.equal((await handle(post({ token: 'push-id-relay-bbbbbbbbbbbb' }), env, google.send, 1_020_000)).status, 200);
  assert.equal(google.calls.filter((c) => c.url.startsWith('https://oauth2')).length, 0, 'reused the token from the first test');

  const gone = fakeGoogle(404);
  assert.equal((await handle(post({ token: 'push-id-relay-cccccccccccc' }), env, gone.send, 1_000_000)).status, 410);
});

test('the relay refuses anything but a push ID, and works only once it has a key', async () => {
  const google = fakeGoogle();
  assert.equal((await handle(new Request('https://relay.example/'), env, google.send)).status, 405);
  assert.equal((await handle(post({ token: 'short' }), env, google.send)).status, 400);
  assert.equal((await handle(post({ token: 'push-id-relay-dddddddddddd', title: 'x' }), { SERVICE_ACCOUNT: '' }, google.send)).status, 503);
  assert.equal(google.calls.length, 0);
});
