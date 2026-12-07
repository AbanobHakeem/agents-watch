import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { AntigravityAdapter } from '../src/adapters/antigravity.ts';
import { parseStep, parseSummary, workspaceFromBlob } from '../src/adapters/antigravity-parse.ts';
import { Store } from '../src/core/store.ts';
import { ProcessScanner, agentSourceOf } from '../src/platform/processes.ts';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const step = (type: string, extra: object = {}) =>
  JSON.stringify({ type, source: 'MODEL', status: 'DONE', created_at: new Date().toISOString(), ...extra });

/** The metadata blob: a tag, the length of the string, the string. */
function blob(uri: string): Buffer {
  const text = Buffer.from(uri);
  const length = text.length < 128 ? [text.length] : [(text.length & 0x7f) | 0x80, text.length >> 7];
  return Buffer.concat([Buffer.from([0x0a, ...length]), text, Buffer.from([0x12, 0x01, 0x78])]);
}

test('reads the request out of the wrapping the IDE adds', () => {
  const parsed = parseStep(
    step('USER_INPUT', { content: '<USER_REQUEST>\nAdd a login page\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>' }),
  )!;
  assert.equal(parsed.prompt, 'Add a login page');
  assert.equal(parsed.turnOpen, true);
});

test('a reply with tool calls keeps the turn open, one without ends it', () => {
  const calling = parseStep(
    step('PLANNER_RESPONSE', {
      tool_calls: [
        { name: 'view_file', args: { AbsolutePath: JSON.stringify('/work/app/main.ts') } },
        { name: 'run_command', args: { CommandLine: JSON.stringify('npm test') } },
      ],
    }),
  )!;
  assert.equal(calling.turnOpen, true);
  assert.deepEqual(calling.events.map((e) => e.summary), ['Read main.ts', 'Run: npm test']);

  const done = parseStep(step('PLANNER_RESPONSE', { content: 'All done.' }))!;
  assert.equal(done.turnOpen, false);
  assert.deepEqual(done.events.map((e) => e.kind), ['assistant', 'finished']);

  const asking = parseStep(step('PLANNER_RESPONSE', { tool_calls: [{ name: 'ask_question', args: {} }] }))!;
  assert.equal(asking.turnOpen, false);
  assert.equal(asking.asking, true);
});

test('skips what it does not understand', () => {
  assert.equal(parseStep('{half'), undefined);
  assert.equal(parseStep('{}'), undefined);
  const system = parseStep(step('CHECKPOINT', { source: 'SYSTEM', content: 'x' }))!;
  assert.deepEqual(system, { time: system.time, events: [] });
});

test('finds the project folder in a metadata blob', () => {
  for (const folder of [path.join(os.tmpdir(), 'my app'), path.join(os.tmpdir(), 'long'.repeat(50))]) {
    assert.equal(workspaceFromBlob(blob(pathToFileURL(folder).href)), folder);
  }
  assert.equal(workspaceFromBlob(Buffer.from('nothing here')), undefined);
});

test('reads a conversation summary row', () => {
  const folder = path.join(os.tmpdir(), 'site');
  const s = parseSummary({
    conversation_id: 'abc',
    title: '',
    preview: 'Fix the footer',
    last_modified_time: '2026-09-02 14:08:29.216948665+00:00',
    workspace_uris: JSON.stringify([pathToFileURL(folder).href]),
    status: 'CASCADE_RUN_STATUS_IDLE',
    not_fully_idle: 0,
    killed: 0,
  })!;
  assert.equal(s.title, 'Fix the footer');
  assert.equal(s.cwd, folder);
  assert.equal(s.lastEventAt, '2026-09-02T14:08:29.216Z');
  assert.equal(s.turnOpen, false);
  assert.equal(parseSummary({ conversation_id: 'abc' }), undefined);
});

test('recognises both Antigravity programs', () => {
  for (const name of ['antigravity', 'antigravity-ide', 'Antigravity IDE.exe']) {
    assert.equal(agentSourceOf({ name }), 'antigravity', name);
  }
  assert.equal(agentSourceOf({ name: 'antigravity-updater' }), undefined);
});

test('shows IDE and app conversations, with folder and plan', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-antigravity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = {
    brain: path.join(root, 'ide', 'brain'),
    conversations: path.join(root, 'ide', 'conversations'),
    summaries: path.join(root, 'app', 'conversation_summaries.db'),
  };
  const project = path.join(root, 'project');
  const logs = path.join(paths.brain, 'one', '.system_generated', 'logs');
  for (const dir of [logs, paths.conversations, path.dirname(paths.summaries), project]) fs.mkdirSync(dir, { recursive: true });
  const transcript = path.join(logs, 'transcript.jsonl');
  fs.writeFileSync(transcript, `${step('USER_INPUT', { content: 'Tidy the docs' })}\n`);
  fs.writeFileSync(path.join(paths.brain, 'one', 'implementation_plan.md'), '# Plan\n');
  fs.mkdirSync(path.join(paths.brain, 'tempmediaStorage'));

  const conversation = new DatabaseSync(path.join(paths.conversations, 'one.db'));
  conversation.exec('CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)');
  conversation.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', blob(pathToFileURL(project).href));
  conversation.close();

  const app = new DatabaseSync(paths.summaries);
  app.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT,
    last_modified_time TEXT, workspace_uris TEXT, status TEXT, parent_conversation_id TEXT,
    agent_name TEXT, not_fully_idle INTEGER, killed INTEGER)`);
  const insert = app.prepare('INSERT INTO conversation_summaries (conversation_id, title, last_modified_time) VALUES (?, ?, ?)');
  insert.run('two', 'Recent chat', new Date().toISOString());
  insert.run('old', 'Old chat', '2020-01-01 00:00:00+00:00');
  app.close();

  const store = new Store();
  const adapter = new AntigravityAdapter(store, new ProcessScanner(), paths);
  await adapter.refresh();

  assert.deepEqual(store.list().map((a) => a.id).sort(), ['antigravity:one', 'antigravity:two']);
  const one = store.get('antigravity:one')!;
  assert.equal(one.title, 'Tidy the docs');
  assert.equal(one.cwd, project);
  assert.equal(one.status, 'running');
  assert.equal(one.hasPlan, true);

  fs.appendFileSync(transcript, `${step('PLANNER_RESPONSE', { content: 'Done.' })}\n`);
  await adapter.refresh();
  assert.equal(store.get('antigravity:one')!.status, 'waiting');
  assert.equal(store.eventsFor('antigravity:one').length, 3);

  const yesterday = new Date(Date.now() - 25 * 60 * 60_000);
  fs.utimesSync(transcript, yesterday, yesterday);
  await adapter.refresh();
  assert.equal(store.get('antigravity:one'), undefined);
});
