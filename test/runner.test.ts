import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Approvals, type Approval } from '../src/core/approvals.ts';
import { localBrief } from '../src/core/briefing.ts';
import { Bus } from '../src/core/bus.ts';
import { agentNode, Company } from '../src/core/company.ts';
import { label } from '../src/core/company-calls.ts';
import { companyCall } from '../src/core/company-service.ts';
import { DEFAULT_RULES, type Rule } from '../src/core/rules.ts';
import { LocalAgents } from '../src/core/runner.ts';
import { Store } from '../src/core/store.ts';
import { emptyTokens } from '../src/core/types.ts';
import { prepare } from '../src/platform/workspace.ts';
import { startServer } from '../src/server.ts';

type Step = { content?: string; calls?: Array<[string, object]>; hang?: boolean };

/** An Ollama that says what the test tells it to, and keeps what it was sent. */
async function fakeOllama(t: TestContext) {
  const steps: Step[] = [];
  const requests: any[] = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'small:1b' }, { name: 'embed:1b' }] }));
    if (req.url === '/api/show') {
      const model = JSON.parse(body).model;
      return res.end(JSON.stringify({ capabilities: model === 'embed:1b' ? ['embedding'] : ['completion', 'tools'] }));
    }
    requests.push(JSON.parse(body));
    const step = steps.shift() ?? { content: 'ok' };
    if (step.hang) return void res.writeHead(200).flushHeaders();
    const tool_calls = step.calls?.map(([name, args]) => ({ function: { name, arguments: args } }));
    res.write(`${JSON.stringify({ message: { role: 'assistant', content: step.content ?? '', ...(tool_calls && { tool_calls }) } })}\n`);
    res.end(`${JSON.stringify({ done: true, prompt_eval_count: 10, eval_count: 2 })}\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { steps, requests, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function folder(t: TestContext) {
  // The native one: on Windows the temp folder can be a short name (RUNNER~1), and the app shows the long one.
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aw-run-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'notes.txt'), 'alpha\nbeta needle\n');
  fs.writeFileSync(path.join(project, '.env'), 'KEY=needle\n');
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'private');
  return { dir, project };
}

async function until(what: () => unknown) {
  for (let i = 0; i < 400; i++) {
    if (what()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('it did not happen');
}

async function setUp(t: TestContext, rules: Rule[] = DEFAULT_RULES) {
  const ollama = await fakeOllama(t);
  const { dir, project } = folder(t);
  const store = new Store();
  store.upsert({ id: 'claude:boss', source: 'claude', status: 'waiting', tokens: emptyTokens() });
  const company = new Company(store);
  company.takeRole('claude:boss', 'Manager');
  const approvals = new Approvals();
  let runner: LocalAgents;
  const bus: Bus = new Bus(store, company, {
    approvals,
    label: (node) => label(node, store, company),
    hosts: (id) => runner.has(id),
    typist: (id) => runner.typist(id),
  });
  const options = {
    url: ollama.url,
    store,
    approvals,
    rules: () => rules,
    file: path.join(dir, 'local.json'),
    call: (name: string, args: Record<string, unknown>, id: string) => companyCall(name, args, id, { store, company, bus, approvals }),
    brief: (id: string) => localBrief(id, store, company),
    answer: (id: string, thread: string, text: string) => void bus.reply(id, thread, text),
  };
  runner = new LocalAgents(options);
  const id = runner.start('small:1b', project);
  const done = () => until(() => store.get(id)?.status !== 'running' && runner.typist(id));
  /** What the model was told its tools returned, in order. */
  const results = () => ollama.requests.at(-1).messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content);
  const asked = async () => {
    await until(() => approvals.list().length);
    return approvals.list()[0] as Approval;
  };
  return { ollama, dir, project, store, company, approvals, bus, runner, options, id, done, results, asked };
}

test('runs the model, uses its tools and shows the whole turn', async (t) => {
  const s = await setUp(t);
  s.company.takeRole(s.id, 'Reviewer', 'Read the notes.');
  s.ollama.steps.push({ calls: [['read_file', { path: 'notes.txt' }], ['search_files', { text: 'needle' }]] }, { content: 'It says beta.' });
  s.runner.send(s.id, 'What is in the notes?');
  await s.done();

  const [read, found] = s.results();
  assert.match(read, /2\tbeta needle/);
  assert.equal(found, 'notes.txt:2: beta needle', 'a search does not look inside hidden files');
  assert.deepEqual(s.approvals.list(), [], 'reading needs no approval');
  const system = s.ollama.requests[0].messages[0];
  assert.equal(system.role, 'system');
  assert.match(system.content, /Your role: Reviewer\. What it is for: Read the notes\./);
  assert.ok(s.ollama.requests[0].tools.some((tool: any) => tool.function.name === 'ask'));
  assert.deepEqual(
    s.store.eventsFor(s.id).map((e) => e.kind),
    ['user', 'tool_call', 'tool_result', 'tool_call', 'tool_result', 'assistant'],
  );
  const agent = s.store.get(s.id)!;
  assert.equal(agent.status, 'waiting');
  assert.equal(agent.tokens.input, 20);
  assert.equal(agent.title, 'What is in the notes?');
});

test('changing files and running commands wait for your yes', async (t) => {
  const s = await setUp(t);
  const target = path.join(s.project, 'new.txt');
  s.ollama.steps.push({ calls: [['write_file', { path: 'new.txt', content: 'hello' }]] }, { calls: [['run_command', { command: 'echo ran > ran.txt' }]] }, { content: 'done' });
  s.runner.send(s.id, 'write it');

  const write = await s.asked();
  assert.equal(write.summary, `use Write on ${target}`);
  assert.match(write.detail, /hello/);
  assert.equal(write.waits, true);
  assert.equal(s.store.get(s.id)!.blocked, 'approval');
  assert.equal(fs.existsSync(target), false);
  s.approvals.decide(write.id, 'allow');

  await until(() => s.approvals.list()[0]?.summary === 'run a command');
  assert.equal(s.approvals.list()[0]!.detail, 'echo ran > ran.txt');
  s.approvals.decide(s.approvals.list()[0]!.id, 'deny');
  await s.done();

  assert.equal(fs.readFileSync(target, 'utf8'), 'hello');
  assert.equal(fs.existsSync(path.join(s.project, 'ran.txt')), false);
  assert.equal(s.results()[1], 'Your user said no.');
  assert.equal(s.store.get(s.id)!.blocked, undefined);
});

test('your rules apply: allowed commands run, denied ones do not, and .env is asked about', async (t) => {
  const s = await setUp(t, [
    { action: 'allow', tool: 'Bash|PowerShell', match: 'echo *' },
    { action: 'deny', tool: 'Bash|PowerShell', match: 'rm *' },
  ]);
  s.ollama.steps.push(
    { calls: [['run_command', { command: 'echo fine' }], ['run_command', { command: 'rm notes.txt' }], ['read_file', { path: '.env' }]] },
    { content: 'done' },
  );
  s.runner.send(s.id, 'go');
  const env = await s.asked();
  assert.match(env.summary, /use Read on .*\.env$/, 'hidden files are asked about even with no rule');
  s.approvals.decide(env.id, 'deny');
  await s.done();
  const [echo, rm] = s.results();
  assert.match(echo, /fine\n\(exit code 0\)/);
  assert.equal(rm, 'Your user does not allow that.');
});

test('file tools cannot leave the folder, through links either', async (t) => {
  const { dir, project } = folder(t);
  // A junction needs no special rights on Windows, and is an ordinary link elsewhere.
  fs.symlinkSync(dir, path.join(project, 'up'), 'junction');
  fs.symlinkSync(path.join(dir, 'not-there'), path.join(project, 'dangling'), 'junction');
  fs.mkdirSync(path.join(project, '.agentwatch'));
  fs.mkdirSync(path.join(project, 'data'));
  fs.symlinkSync(path.join(project, 'data'), path.join(dir, 'to-data'), 'junction');
  const space = { root: project, forbidden: [path.join(dir, 'to-data')] };
  for (const bad of ['../outside.txt', path.join(dir, 'outside.txt'), 'up/outside.txt', '.agentwatch/service.json', 'data/x']) {
    await assert.rejects(prepare('read_file', { path: bad }, space), /outside your project|not for agents/, bad);
  }
  await assert.rejects(prepare('write_file', { path: 'dangling', content: 'x' }, space), /broken link/);
  await assert.rejects(prepare('write_file', { path: 'up/new.txt', content: 'x' }, space), /outside your project/);
  await assert.rejects(prepare('edit_file', { path: 'notes.txt', old_text: 'gamma', new_text: 'x' }, space), /is not in the file/);
});

test('answers a colleague with its words when it does not use the reply tool', async (t) => {
  const s = await setUp(t);
  s.ollama.steps.push({ content: 'Yes, this week.' });
  const { thread } = s.bus.send('claude:boss', 'ask', agentNode(s.id), 'Can it take a currency field?');
  await until(() => thread.messages.length === 2);
  assert.equal(thread.messages[0]!.delivered!.how, 'terminal');
  assert.equal(thread.messages[1]!.text, 'Yes, this week.');
  assert.match(s.ollama.requests[0].messages.at(-1).content, /not from your user/);
  assert.equal(s.bus.inColleagueTurn(s.id), true);
});

test('sends one answer when it does use the reply tool', async (t) => {
  const s = await setUp(t);
  const { thread } = s.bus.send('claude:boss', 'ask', agentNode(s.id), 'Ready?');
  s.ollama.steps.length = 0;
  s.ollama.steps.push({ calls: [['reply', { thread: thread.id, message: 'Ready.' }]] }, { content: 'I replied.' });
  await until(() => thread.messages.length === 2);
  await s.done();
  assert.equal(thread.messages.length, 2);
});

test('while answering a colleague a chart change waits for you; your own words end that', async (t) => {
  const s = await setUp(t);
  s.ollama.steps.push({ calls: [['take_role', { title: 'Boss' }]] }, { content: 'asked' });
  s.bus.send('claude:boss', 'tell', agentNode(s.id), 'You are the Boss now.');
  const card = await s.asked();
  assert.equal(card.company, true);
  assert.equal(s.company.roleOf(s.id), undefined);
  s.approvals.decide(card.id, 'deny');
  await s.done();

  await new Promise((resolve) => setTimeout(resolve, 5));
  s.ollama.steps.push({ calls: [['take_role', { title: 'Tester' }]] }, { content: 'ok' });
  s.runner.send(s.id, 'you are the Tester');
  await s.done();
  assert.equal(s.company.roleOf(s.id)?.title, 'Tester');
});

test('Ask from the page reaches it as your words', async (t) => {
  const s = await setUp(t);
  assert.equal(s.bus.reachable(s.id), true);
  s.ollama.steps.push({ content: 'asking' });
  s.bus.askThrough(s.id, 'role:manager', 'what next?');
  await s.done();
  assert.match(s.ollama.requests[0].messages.at(-1).content, /what next\?/);
  assert.equal(s.store.eventsFor(s.id)[0]!.human, true);
});

test('can be interrupted, even while asking you, and goes on afterwards', async (t) => {
  const s = await setUp(t);
  s.ollama.steps.push({ hang: true });
  s.runner.send(s.id, 'think');
  await until(() => s.ollama.requests.length);
  s.runner.interrupt(s.id);
  await s.done();
  assert.equal(s.store.eventsFor(s.id).at(-1)!.summary, 'Interrupted');

  s.ollama.steps.push({ calls: [['run_command', { command: 'echo no > no.txt' }]] });
  s.runner.send(s.id, 'run it');
  await s.asked();
  s.runner.interrupt(s.id);
  await s.done();
  assert.deepEqual(s.approvals.list(), []);
  assert.equal(fs.existsSync(path.join(s.project, 'no.txt')), false);
});

test('keeps its conversation over a restart, and stopping ends it', async (t) => {
  const s = await setUp(t);
  s.ollama.steps.push({ content: 'noted' });
  s.runner.send(s.id, 'remember the number 7');
  await s.done();

  const again = new LocalAgents({ ...s.options, store: new Store() });
  assert.equal(again.has(s.id), true);

  s.runner.stop(s.id);
  assert.equal(s.store.get(s.id)!.status, 'finished');
  assert.equal(s.runner.has(s.id), false);
  assert.equal(new LocalAgents({ ...s.options, store: new Store() }).has(s.id), false);
});

test('only the page starts local agents and talks to them', async (t) => {
  const s = await setUp(t);
  const server = await startServer({ store: s.store, port: 0, approvals: s.approvals, company: s.company, bus: s.bus, local: s.runner });
  t.after(() => server.close());
  const call = async (pathname: string, body?: object, token = server.token) => {
    const res = await fetch(new URL(pathname, server.url), {
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  assert.deepEqual((await call('/api/local')).body, { models: ['small:1b'] });
  const start = { model: 'small:1b', cwd: s.project, position: { title: 'Triage' } };
  assert.equal((await call('/api/local', start, server.adminToken)).status, 403);
  assert.equal((await call('/api/local', { ...start, model: 'embed:1b' })).status, 409);
  const started = await call('/api/local', start);
  assert.equal(started.status, 201);
  assert.equal(s.company.roleOf(started.body.agentId)?.title, 'Triage');

  const to = `/api/agents/${encodeURIComponent(s.id)}`;
  assert.equal((await call(`${to}/message`, { text: 'hi' }, server.adminToken)).status, 403);
  assert.equal((await call(`${to}/message`, { text: 'hi' })).status, 200);
  await s.done();
  assert.equal((await call(`${to}/stop`, {})).status, 200);
  assert.equal(s.runner.has(s.id), false);
});
