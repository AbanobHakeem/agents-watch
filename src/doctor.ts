// `aw doctor`: what works on this computer. Meant to be pasted into a bug report, so it prints
// counts and yes or no, never names of projects, sessions or files.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hooksInstalled } from './platform/claude-hooks.ts';
import { agentPaths } from './platform/paths.ts';
import { agentSourceOf, listProcesses, startedMs } from './platform/processes.ts';
import { findOnPath, spawnPty } from './platform/pty.ts';

const TERMINAL_MS = 10_000;

/** Your home folder holds your user name, so it is shown as "~". */
export function hideHome(text: string, home = os.homedir()): string {
  return text.split(home).join('~');
}

function count(dir: string, ending: string): number {
  try {
    return fs.readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith(ending)).length;
  } catch {
    return 0;
  }
}

function folder(label: string, dir: string, ending: string): string {
  const found = fs.existsSync(dir);
  return `${label}: ${found ? `${count(dir, ending)} ${ending} files in` : 'not found:'} ${hideHome(dir)}`;
}

/** Start a program in a terminal and read what it prints. */
function tryTerminal(): Promise<void> {
  return new Promise((resolve, reject) => {
    const pty = spawnPty({
      command: process.execPath,
      args: ['-e', "console.log('terminal-' + 'works')"],
      cwd: os.tmpdir(),
      cols: 80,
      rows: 24,
    });
    let output = '';
    const timer = setTimeout(() => {
      pty.kill(true);
      reject(new Error('no output'));
    }, TERMINAL_MS);
    pty.onData((data) => (output += data));
    // The program ends by itself, so there is nothing to close.
    pty.onExit(() => {
      clearTimeout(timer);
      if (output.includes('terminal-works')) resolve();
      else reject(new Error('no output'));
    });
  });
}

export async function doctor(): Promise<void> {
  let broken = false;
  const say = (ok: boolean, text: string) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${text}`);
    broken ||= !ok;
  };
  console.log(`${os.type()} ${os.release()} (${process.platform} ${process.arch}), Node ${process.versions.node}\n`);

  try {
    const all = await listProcesses();
    const self = all.find((p) => p.pid === process.pid);
    say(!!self && Number.isFinite(startedMs(self)), `process list: ${all.length} processes, with start times`);
    const agents = new Map<string, number>();
    for (const p of all) {
      const source = agentSourceOf(p);
      if (source) agents.set(source, (agents.get(source) ?? 0) + 1);
    }
    console.log(`      agent processes: ${[...agents].map(([s, n]) => `${s} ${n}`).join(', ') || 'none running'}`);
  } catch (err) {
    say(false, `process list: ${hideHome((err as Error).message)}`);
  }

  try {
    await tryTerminal();
    say(true, 'terminal: a program started and its output came back');
  } catch (err) {
    say(false, `terminal: ${hideHome((err as Error).message)}`);
  }

  const paths = agentPaths();
  // Missing folders are not failures: the tool may simply not be installed.
  console.log(`\n      ${folder('Claude Code sessions', paths.claude.sessions, '.json')}`);
  console.log(`      ${folder('Claude Code transcripts', paths.claude.projects, '.jsonl')}`);
  console.log(`      ${folder('Codex sessions', paths.codex.sessions, '.jsonl')}`);
  console.log(`      ${folder('Antigravity IDE conversations', paths.antigravity.brain, '.jsonl')}`);
  console.log(`      Antigravity app summaries: ${fs.existsSync(paths.antigravity.summaries) ? 'found' : 'not found'}`);
  for (const command of ['claude', 'codex']) {
    const file = findOnPath(command);
    console.log(`      ${command}: ${file ? hideHome(path.normalize(file)) : 'not on PATH'}`);
  }
  try {
    console.log(`      Claude approvals: ${hooksInstalled() ? 'on' : 'off'}`);
  } catch (err) {
    say(false, `Claude settings: ${hideHome((err as Error).message)}`);
  }
  if (broken) process.exitCode = 1;
}
