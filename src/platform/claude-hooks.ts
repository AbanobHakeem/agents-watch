// Adds or removes AgentWatch's hooks in Claude Code's settings. Only `aw hooks` (approvals) and
// `aw company` (messages) call this, and each touches only its own events.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentPaths } from './paths.ts';

// TypeScript in a source checkout, compiled JavaScript in an installed package.
const SCRIPT = import.meta.url.endsWith('.ts') ? '../hook.ts' : '../hook.js';
export const HOOK_SCRIPT = fileURLToPath(new URL(SCRIPT, import.meta.url));

interface Entry {
  event: string;
  timeout: number;
  /** Runs in the background and wakes Claude when it exits with code 2. */
  asyncRewake?: boolean;
}

export const APPROVAL_HOOKS: Entry[] = [
  { event: 'PreToolUse', timeout: 10 },
  // This one waits for your answer.
  { event: 'PermissionRequest', timeout: 600 },
];

export const COMPANY_HOOKS: Entry[] = [
  { event: 'SessionStart', timeout: 10 },
  // Waits in the background for a colleague's message, for up to a day.
  { event: 'Stop', timeout: 86_400, asyncRewake: true },
];

export function settingsFile(): string {
  return path.join(agentPaths().claude.root, 'settings.json');
}

const OURS = /[\\/](src[\\/]hook\.ts|agentwatch[\\/]dist[\\/]hook\.js)$/;
const isOurs = (handler: any) => {
  const script = String(handler?.args?.[0] ?? '');
  return script === HOOK_SCRIPT || OURS.test(script);
};

function read(file: string): any {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON; nothing was changed`);
  }
}

/** Remove our handlers, keeping everyone else's exactly as they were. */
function strip(settings: any, entries: Entry[]): void {
  for (const { event } of entries) {
    const groups = settings.hooks?.[event];
    if (!Array.isArray(groups)) continue;
    const kept = groups
      .map((g: any) => (Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter((h: any) => !isOurs(h)) } : g))
      .filter((g: any) => !Array.isArray(g.hooks) || g.hooks.length);
    if (kept.length) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
}

export function hooksInstalled(file = settingsFile(), entries = APPROVAL_HOOKS): boolean {
  const hooks = read(file).hooks ?? {};
  return entries.every(({ event }) => hooks[event]?.some((g: any) => g.hooks?.some(isOurs)));
}

export function setHooks(install: boolean, file = settingsFile(), entries = APPROVAL_HOOKS): void {
  const settings = read(file);
  strip(settings, entries);
  if (install) {
    settings.hooks ??= {};
    for (const { event, ...settingsOfHook } of entries) {
      // "args" runs node directly, with no shell, on every system.
      const handler = { type: 'command', command: process.execPath, args: [HOOK_SCRIPT], ...settingsOfHook };
      (settings.hooks[event] ??= []).push({ matcher: '*', hooks: [handler] });
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.before-agentwatch`);
  // Write beside it and swap in, so Claude never reads a half-written file.
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(settings, null, 2) + '\n');
  fs.renameSync(`${file}.tmp`, file);
}
