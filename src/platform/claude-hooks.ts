// Adds or removes AgentWatch's two hooks in Claude Code's settings. Only `aw hooks` calls this.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentPaths } from './paths.ts';

export const HOOK_SCRIPT = fileURLToPath(new URL('../hook.ts', import.meta.url));

const ENTRIES = [
  { event: 'PreToolUse', timeout: 10 },
  // This one waits for your answer.
  { event: 'PermissionRequest', timeout: 600 },
];

export function settingsFile(): string {
  return path.join(agentPaths().claude.root, 'settings.json');
}

const isOurs = (handler: any) => /[\\/]src[\\/]hook\.ts$/.test(String(handler?.args?.[0] ?? ''));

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
function strip(settings: any): void {
  for (const { event } of ENTRIES) {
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

export function hooksInstalled(file = settingsFile()): boolean {
  const hooks = read(file).hooks ?? {};
  return ENTRIES.every(({ event }) => hooks[event]?.some((g: any) => g.hooks?.some(isOurs)));
}

export function setHooks(install: boolean, file = settingsFile()): void {
  const settings = read(file);
  strip(settings);
  if (install) {
    settings.hooks ??= {};
    for (const { event, timeout } of ENTRIES) {
      // "args" runs node directly, with no shell, on every system.
      const handler = { type: 'command', command: process.execPath, args: [HOOK_SCRIPT], timeout };
      (settings.hooks[event] ??= []).push({ matcher: '*', hooks: [handler] });
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.before-agentwatch`);
  // Write beside it and swap in, so Claude never reads a half-written file.
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(settings, null, 2) + '\n');
  fs.renameSync(`${file}.tmp`, file);
}
