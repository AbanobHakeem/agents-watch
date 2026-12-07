import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { describe, listCommands } from '../src/platform/commands.ts';
// @ts-expect-error plain JavaScript served to the browser
import { matchCommands, slashQuery } from '../web/complete.js';

test('finds built-in, your own and the project\'s commands and skills', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-cmd-home-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-cmd-proj-'));
  t.after(() => [home, project].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  fs.mkdirSync(path.join(home, '.claude', 'commands', 'git'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'commands', 'git', 'ship.md'), '---\ndescription: Commit and push\n---\nDo it');
  fs.mkdirSync(path.join(home, '.claude', 'skills', 'deploy'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: "Ship to prod"\n---\n');
  fs.mkdirSync(path.join(project, '.claude', 'commands'), { recursive: true });
  fs.writeFileSync(path.join(project, '.claude', 'commands', 'usage.md'), '# Our own usage report');
  fs.mkdirSync(path.join(home, '.codex', 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'prompts', 'tidy.md'), 'Tidy the code');

  const claude = await listCommands('claude', project, home);
  const by = (name: string) => claude.find((c) => c.name === name);
  assert.deepEqual(by('git:ship'), { name: 'git:ship', description: 'Commit and push', from: 'yours' });
  assert.deepEqual(by('deploy'), { name: 'deploy', description: 'Ship to prod', from: 'yours' });
  assert.deepEqual(by('usage'), { name: 'usage', description: 'Our own usage report', from: 'project' }, 'the project wins');
  assert.equal(by('compact')?.from, 'built-in');

  const codex = await listCommands('codex', project, home);
  assert.ok(codex.some((c) => c.name === 'prompts:tidy') && codex.some((c) => c.name === 'approvals'));
  assert.deepEqual(await listCommands('antigravity', project, home), []);
});

test('reads a description from front matter or the first line', () => {
  assert.equal(describe('---\nname: x\ndescription: Hello there\n---\nBody'), 'Hello there');
  assert.equal(describe('\n# Title line\nmore'), 'Title line');
});

test('completes what is typed, best matches first', () => {
  assert.equal(slashQuery('/us'), 'us');
  assert.equal(slashQuery('/'), '');
  assert.equal(slashQuery('/usage now'), undefined);
  assert.equal(slashQuery('hello'), undefined);
  const list = [
    { name: 'status', description: 'Show status' },
    { name: 'usage', description: 'Plan usage' },
    { name: 'remote-control', description: 'Continue from your phone' },
  ];
  assert.deepEqual(matchCommands(list, 'us').map((c: { name: string }) => c.name), ['usage', 'status']);
  assert.deepEqual(matchCommands(list, 'phone').map((c: { name: string }) => c.name), ['remote-control']);
  assert.equal(matchCommands(list, '').length, 3);
});
