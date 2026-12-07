// A stand-in model server in both formats; no real model is needed.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { localStatus, LocalProxy } from '../src/adapters/local.ts';
import { newMessages, Reply } from '../src/adapters/local-parse.ts';
import { Store } from '../src/core/store.ts';

const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;

let model: http.Server;
let proxy: LocalProxy;
let url: string;
const store = new Store();
const received: Array<{ path: string; headers: http.IncomingHttpHeaders; body: string }> = [];

before(async () => {
  model = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      received.push({ path: req.url!, headers: req.headers, body });
      if (req.url === '/api/ps') return res.end('{"models":[{"name":"llama-test"}]}');
      if (req.url === '/v1/chat/completions' && body.includes('"fail"')) return res.writeHead(500).end('boom');
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(sse({ choices: [{ delta: { content: 'Let me ' } }] }));
        res.write(sse({ choices: [{ delta: { content: 'look.' } }] }));
        res.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'shell', arguments: '{"comm' } }] } }] }));
        res.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'and":"ls"}' } }] } }] }));
        res.write(sse({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 5 } }));
        return res.end('data: [DONE]\n\n');
      }
      if (req.url === '/api/chat') {
        return res.end(JSON.stringify({ message: { content: 'All done' }, done: true, prompt_eval_count: 30, eval_count: 2 }));
      }
      res.end('other');
    });
  });
  await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
  proxy = new LocalProxy(store, `http://127.0.0.1:${(model.address() as AddressInfo).port}`);
  url = await proxy.start(0);
});
after(async () => {
  await proxy.stop();
  model.closeAllConnections();
  model.close();
});

function send(path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode!, text }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

const messages = [
  { role: 'system', content: 'You are an agent' },
  { role: 'user', content: [{ type: 'text', text: 'list the files' }] },
];

test('passes a streamed answer through unchanged and records it as one agent', async () => {
  const answer = await send('/v1/chat/completions', { model: 'm', messages });
  assert.equal(answer.status, 200);
  assert.match(answer.text, /Let me /);
  assert.match(answer.text, /\[DONE\]/);

  const [agent] = store.list();
  assert.equal(agent?.source, 'local');
  assert.equal(agent?.title, 'list the files');
  assert.equal(agent?.status, 'running', 'it asked for a tool, so the agent is running it');
  assert.equal(agent?.contextTokens, 12);
  assert.deepEqual(
    store.eventsFor(agent!.id).map((e) => `${e.kind}:${e.summary}`),
    ['user:list the files', 'assistant:Let me look.', 'tool_call:shell: ls'],
  );

  // The next request repeats the conversation: only what is new is added.
  await send('/v1/chat/completions', {
    model: 'm',
    messages: [...messages, { role: 'assistant', content: 'Let me look.' }, { role: 'tool', content: 'a.txt' }],
  });
  assert.equal(store.list().length, 1);
  assert.equal(store.eventsFor(agent!.id).filter((e) => e.kind === 'user').length, 1);
  assert.equal(store.eventsFor(agent!.id)[3]?.kind, 'tool_result');
  assert.deepEqual(store.get(agent!.id)?.tokens.output, 10);
});

test("records Ollama's own format, and lets an agent name itself", async () => {
  await send('/api/chat', { model: 'o', messages }, { 'x-agentwatch-agent': 'reviewer' });
  const agent = store.list().find((a) => a.title === 'reviewer')!;
  assert.equal(agent.status, 'waiting');
  assert.equal(agent.lastAction, 'All done');
  assert.equal(received.at(-1)?.headers['x-agentwatch-agent'], undefined);
});

test('shows a failing server, and passes other paths through untouched', async () => {
  const failed = await send('/v1/chat/completions', { model: 'fail', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(failed.status, 500);
  assert.equal(failed.text, 'boom');
  assert.match(store.list().find((a) => a.title === 'x')!.lastAction!, /answered 500/);
  const count = store.list().length;
  assert.equal((await send('/api/show', { name: 'm' })).text, 'other');
  assert.equal(store.list().length, count);
});

test('refuses web pages and unexpected Host headers', async () => {
  const before = received.length;
  assert.equal((await send('/api/chat', {}, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await send('/api/chat', {}, { Host: 'evil.example' })).status, 403);
  assert.equal(received.filter((r) => r.path === '/api/chat').length, received.slice(0, before).filter((r) => r.path === '/api/chat').length);
});

test('reports loaded models, and says so when the server is unreachable', async () => {
  assert.deepEqual(await proxy.loadedModels(), ['llama-test']);
  const gone = new LocalProxy(new Store(), 'http://127.0.0.1:1');
  const address = await gone.start(0);
  try {
    assert.deepEqual(await gone.loadedModels(), []);
    const res = await fetch(`${address}/api/chat`, { method: 'POST', body: '{"messages":[]}' });
    assert.equal(res.status, 502);
  } finally {
    await gone.stop();
  }
});

test('first sight of a long conversation records only its latest turn', () => {
  const long = { model: 'm', messages: [{ role: 'user', content: 'old' }, { role: 'assistant' }, { role: 'user', content: 'new' }] };
  assert.deepEqual(newMessages(long, 0).map((e) => e.summary), ['new']);
  assert.deepEqual(new Reply().end(), []);
  assert.equal(localStatus({ inFlight: 0, usingTool: true, lastEventAt: '2000-01-01T00:00:00Z' }), 'idle');
});
