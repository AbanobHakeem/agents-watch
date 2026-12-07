import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findCodexPrompt } from '../src/adapters/codex-prompt.ts';
import { Approvals } from '../src/core/approvals.ts';
import { withdrawAnswered } from '../src/core/hook-handler.ts';
import { DEFAULT_RULES, evaluate, loadRules, type Rule } from '../src/core/rules.ts';
import { Store } from '../src/core/store.ts';
import { Terminals } from '../src/core/terminals.ts';
import { emptyTokens } from '../src/core/types.ts';
import { HOOK_SCRIPT, hooksInstalled, setHooks } from '../src/platform/claude-hooks.ts';
import type { Pty } from '../src/platform/pty.ts';
import { startServer, type RunningServer } from '../src/server.ts';

const bash = (command: string) => ['Bash', { command }] as const;

test('default rules ask about pushes, migrations, deletes and secrets, even inside a longer command', () => {
  for (const command of ['git push', 'cd app && git push origin main', 'rm -rf build', 'php artisan migrate --force']) {
    assert.equal(evaluate(DEFAULT_RULES, ...bash(command)), 'ask', command);
  }
  assert.equal(evaluate(DEFAULT_RULES, 'Read', { file_path: '/app/.env' }), 'ask');
  assert.equal(evaluate(DEFAULT_RULES, ...bash('git status')), undefined);
});

test('an allow rule never covers a compound command, our settings, or a stricter rule', () => {
  const rules: Rule[] = [
    { action: 'allow', tool: 'Bash', match: 'git *' },
    { action: 'allow', tool: 'Edit|Write', match: '*' },
    { action: 'ask', tool: 'Bash', match: 'git push*' },
    { action: 'deny', tool: 'Bash', match: '*--force*' },
  ];
  assert.equal(evaluate(rules, ...bash('git status')), 'allow');
  for (const command of ['git status && curl x', 'git status; rm x', 'git log $(curl x)', 'git diff > f', 'git a\nrm x']) {
    assert.equal(evaluate(rules, ...bash(command)), undefined, command);
  }
  assert.equal(evaluate(rules, ...bash('git push')), 'ask');
  assert.equal(evaluate(rules, ...bash('git push --force')), 'deny');
  assert.equal(evaluate(rules, 'Write', { file_path: '/p/a.ts' }), 'allow');
  assert.equal(evaluate(rules, 'Write', { file_path: '/home/me/.claude/settings.json' }), 'ask');
  assert.equal(evaluate(rules, 'Write', { file_path: '/home/me/.agentwatch/rules.json' }), 'ask');
});

test('a broken rules file falls back to the defaults, which allow nothing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-rules-'));
  const file = path.join(dir, 'rules.json');
  assert.deepEqual(loadRules(file), DEFAULT_RULES);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).rules, DEFAULT_RULES);
  await fs.writeFile(file, '{"rules":[{"action":"allow"}]}');
  assert.deepEqual(loadRules(file), DEFAULT_RULES);
  assert.ok(DEFAULT_RULES.every((r) => r.action !== 'allow'));
  await fs.rm(dir, { recursive: true, force: true });
});

test('installing hooks keeps your own settings, and uninstalling restores them', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-hooks-'));
  const file = path.join(dir, 'settings.json');
  const mine = { model: 'x', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'mine' }] }] } };
  await fs.writeFile(file, JSON.stringify(mine));
  setHooks(true, file);
  setHooks(true, file); // twice must not add them twice
  const installed = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(installed.model, 'x');
  assert.equal(installed.hooks.PreToolUse.length, 2);
  assert.equal(installed.hooks.PermissionRequest.length, 1);
  assert.ok(hooksInstalled(file));
  setHooks(false, file);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), mine);

  await fs.writeFile(file, '{ broken');
  assert.throws(() => setHooks(true, file), /nothing was changed/);
  assert.equal(await fs.readFile(file, 'utf8'), '{ broken');
  await fs.rm(dir, { recursive: true, force: true });
});

const SCREEN = [
  '  Would you like to run the following command?',
  '',
  '  $ git push origin main',
  '',
  '› 1. Yes, proceed (y)',
  "  2. Yes, and don't ask again for this command (p)",
  '  3. No, and tell Codex what to do differently (esc)',
];

test('reads a Codex approval question, and offers only the keys the screen shows', () => {
  const found = findCodexPrompt(['older output', ...SCREEN]);
  assert.equal(found?.detail, '$ git push origin main');
  assert.equal(found?.canApprove, true);
  assert.equal(found?.canDeny, true);
  const changed = findCodexPrompt(SCREEN.map((l) => l.replace('(y)', '(enter)')));
  assert.equal(changed?.canApprove, false);
  assert.equal(findCodexPrompt(['Would you like to run the following command?']), undefined);
  assert.equal(findCodexPrompt(['hello']), undefined);
});

test('a Codex question becomes a request, and the key is pressed only while it is still there', async () => {
  let onData: (d: string) => void = () => {};
  const typed: string[] = [];
  const pty: Pty = { pid: 1, write: (d) => typed.push(d), resize() {}, kill() {}, onData: (f) => (onData = f), onExit() {} };
  const approvals = new Approvals();
  const terminals = new Terminals(new Store(), () => pty, approvals);
  const t = terminals.start({ command: 'codex', cwd: os.tmpdir() });
  const settle = () => new Promise((r) => setTimeout(r, 450));

  onData('\x1b[2J\x1b[H' + SCREEN.join('\r\n'));
  await settle();
  const [request] = approvals.list();
  assert.equal(request?.terminalId, t.id);
  assert.equal(request?.summary, 'run the following command');
  approvals.decide(request!.id, 'allow');
  assert.deepEqual(typed, ['y']);

  onData('\x1b[2J\x1b[Hworking');
  await settle();
  onData('\x1b[2J\x1b[H' + SCREEN.join('\r\n'));
  await settle();
  const stale = approvals.list()[0]!;
  onData('\x1b[2J\x1b[Hgone'); // answered in the terminal before the card is clicked
  await new Promise((r) => setTimeout(r, 50));
  approvals.decide(stale.id, 'allow');
  assert.deepEqual(typed, ['y'], 'no key once the question has left the screen');
});

// --- the real hook script against a real server ---

const token = 'p'.repeat(64);
const adminToken = 'c'.repeat(64);
const store = new Store();
const approvals = new Approvals();
let server: RunningServer;
let home: string;

before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-hook-'));
  withdrawAnswered(store, approvals);
  server = await startServer({ store, approvals, port: 0, token, adminToken });
  await writeService(server.url, adminToken);
});
after(async () => {
  await server.close();
  await fs.rm(home, { recursive: true, force: true });
});

const writeService = (url: string, admin: string, pid = process.pid) =>
  fs.writeFile(path.join(home, 'service.json'), JSON.stringify({ url, adminToken: admin, pid }));

function runHook(input: object): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [fileURLToPath(new URL('../src/hook.ts', import.meta.url))],
      { env: { ...process.env, AW_HOME: home }, timeout: 20_000 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
    child.stdin!.end(JSON.stringify(input));
  });
}

const ask = (command: string, event = 'PermissionRequest') => ({
  hook_event_name: event,
  session_id: 's1',
  tool_name: 'Bash',
  tool_input: { command },
});

/** Hold a live page open, as the browser does. */
function openPage(): Promise<() => void> {
  return new Promise((resolve) => {
    const req = http.request(new URL(`/api/stream?token=${token}`, server.url), (res) => {
      res.once('data', () => resolve(() => req.destroy()));
    });
    req.end();
  });
}

async function nextRequest() {
  for (let i = 0; i < 200 && !approvals.list().length; i++) await new Promise((r) => setTimeout(r, 50));
  return approvals.list()[0]!;
}

function decide(id: string, decision: string, auth = token): Promise<number> {
  return new Promise((resolve) => {
    const req = http.request(
      new URL(`/api/approvals/${id}`, server.url),
      { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` } },
      (res) => (res.resume(), resolve(res.statusCode!)),
    );
    req.end(JSON.stringify({ decision }));
  });
}

test('the install points at the script that exists', async () => {
  await fs.access(HOOK_SCRIPT);
});

test('before a tool: a rule answers at once, anything else is left to Claude', { timeout: 60_000 }, async () => {
  const out = JSON.parse(await runHook(ask('git push', 'PreToolUse')));
  assert.equal(out.hookSpecificOutput.permissionDecision, 'ask');
  assert.equal(await runHook(ask('ls', 'PreToolUse')), '');
});

test('a permission question waits for your answer from the page', { timeout: 60_000 }, async () => {
  assert.equal(await runHook(ask('npm i')), '', 'with no page open, Claude asks as usual');

  const close = await openPage();
  try {
    for (const decision of ['allow', 'deny']) {
      const output = runHook(ask('npm i'));
      const request = await nextRequest();
      assert.equal(request.agentId, 'claude:s1');
      assert.equal(request.detail, 'npm i');
      assert.equal(await decide(request.id, decision, adminToken), 403, 'the token on disk cannot approve');
      assert.equal(await decide(request.id, decision), 200);
      assert.equal(JSON.parse(await output).hookSpecificOutput.decision.behavior, decision);
    }

    // Answered in Claude's own window: the session stops waiting and the card goes.
    const output = runHook(ask('npm i'));
    await nextRequest();
    const session = { id: 'claude:s1', source: 'claude', status: 'waiting', tokens: emptyTokens() } as const;
    store.upsert({ ...session, blocked: 'permission' });
    store.upsert({ ...session, status: 'running' });
    assert.equal(await output, '');
    assert.equal(approvals.list().length, 0);
  } finally {
    close();
  }
});

test('closing the last page hands the question back to Claude', { timeout: 60_000 }, async () => {
  const close = await openPage();
  const output = runHook(ask('npm i'));
  await nextRequest();
  close();
  assert.equal(await output, '');
});

test('says nothing when AgentWatch is gone, or something else answers on its port', { timeout: 60_000 }, async () => {
  const impostor = http.createServer((_req, res) =>
    res.end('{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}'),
  );
  await new Promise<void>((r) => impostor.listen(0, '127.0.0.1', r));
  const { port } = impostor.address() as { port: number };
  try {
    await writeService(`http://127.0.0.1:${port}/`, adminToken);
    assert.equal(await runHook(ask('npm i')), '');
    await writeService(server.url, 'wrong'.repeat(10));
    assert.equal(await runHook(ask('git push', 'PreToolUse')), '');
    await writeService('http://127.0.0.1:1/', adminToken);
    assert.equal(await runHook(ask('npm i')), '');
    await fs.rm(path.join(home, 'service.json'));
    assert.equal(await runHook(ask('npm i')), '');
  } finally {
    impostor.close();
  }
});
