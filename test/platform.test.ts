import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { describeRequest } from '../src/core/hook-handler.ts';
import { DEFAULT_RULES, evaluate, type Rule } from '../src/core/rules.ts';
import { hideHome } from '../src/doctor.ts';
import { hooksInstalled, setHooks } from '../src/platform/claude-hooks.ts';
import { agentSourceOf } from '../src/platform/processes.ts';

const shell = (command: string) => ['PowerShell', { command }] as const;

test('PowerShell commands are guarded like Bash ones, including by rules written for Bash', () => {
  for (const command of ['git push origin main', 'cd app; git push', 'if ($ok) { git push }', 'Remove-Item build -Recurse -Force']) {
    assert.equal(evaluate(DEFAULT_RULES, ...shell(command)), 'ask', command);
  }
  const rules: Rule[] = [
    { action: 'deny', tool: 'Bash', match: '*drop database*' },
    { action: 'allow', tool: 'Bash', match: 'git *' },
    { action: 'allow', tool: 'PowerShell', match: 'Get-*' },
  ];
  assert.equal(evaluate(rules, ...shell('mysql -e "drop database x"')), 'deny');
  assert.equal(evaluate(rules, ...shell('git status')), undefined); // a Bash allow stays with Bash
  assert.equal(evaluate(rules, ...shell('Get-ChildItem C:\\app')), 'allow');
  assert.equal(evaluate(rules, ...shell('Get-Item (Remove-Item x)')), undefined);
  assert.equal(evaluate(rules, ...shell('Get-ChildItem | Remove-Item')), undefined);

  const card = describeRequest('PowerShell', { command: 'gh pr merge 4' });
  assert.deepEqual([card.gate, card.detail], ['merge', 'gh pr merge 4']);
});

test('Claude Code run by Node is still recognised; other Node programs are not', () => {
  const node = (command: string) => agentSourceOf({ name: 'node.exe', command });
  assert.equal(node('node C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js'), 'claude');
  assert.equal(node('node server.js'), undefined);
});

test('hooks from an installed copy are recognised and removed, other tools’ hooks are not', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-installed-'));
  const file = path.join(dir, 'settings.json');
  const hook = (script: string) => ({ matcher: '*', hooks: [{ type: 'command', command: 'node', args: [script] }] });
  const theirs = hook('/opt/other/dist/hook.js');
  const ours = hook('/usr/lib/node_modules/agentwatch/dist/hook.js');
  await fs.writeFile(file, JSON.stringify({ hooks: { PreToolUse: [theirs, ours], PermissionRequest: [ours] } }));
  assert.equal(hooksInstalled(file), true);
  setHooks(false, file);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).hooks, { PreToolUse: [theirs] });
  await fs.rm(dir, { recursive: true, force: true });
});

test('the doctor does not print where your home folder is', () => {
  assert.equal(hideHome('/home/sam/.claude and /home/sam/bin', '/home/sam'), '~/.claude and ~/bin');
});
