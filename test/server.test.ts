import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { emptyTokens } from '../src/core/types.ts';
import { startServer, type RunningServer } from '../src/server.ts';

let server: RunningServer;
const store = new Store();
const token = 'a'.repeat(64);

// fetch() forbids setting Host, so use http.request for full control over headers.
function get(pathname: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  const url = new URL(pathname, server.url);
  return new Promise((resolve, reject) => {
    const req = http.request(url, { headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

before(async () => {
  store.upsert({ id: 'claude:x', source: 'claude', status: 'running', tokens: emptyTokens() });
  server = await startServer({ store, port: 0, token });
});
after(() => server.close());

const auth = { Authorization: `Bearer ${token}` };

test('serves the page without a token, but no data', async () => {
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.body, /AgentWatch/);
  assert.equal((await get('/api/agents')).status, 401);
  assert.equal((await get('/api/agents', { Authorization: 'Bearer wrong' })).status, 401);
});

test('returns agents and events with the token', async () => {
  const res = await get('/api/agents', auth);
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body)[0].id, 'claude:x');
  assert.equal((await get(`/api/agents/${encodeURIComponent('claude:x')}/events?token=${token}`)).status, 200);
  assert.equal((await get('/api/agents/nope/events', auth)).status, 404);
});

test('refuses other origins and unexpected Host headers', async () => {
  assert.equal((await get('/api/agents', { ...auth, Origin: 'http://evil.example' })).status, 403);
  assert.equal((await get('/api/agents', { ...auth, Host: 'evil.example' })).status, 421);
  const own = new URL(server.url).origin;
  assert.equal((await get('/api/agents', { ...auth, Origin: own })).status, 200);
});
