// Registers AgentWatch's MCP server, `aw mcp`, with Claude Code and Codex, using each tool's own
// `mcp add` and `mcp remove` commands rather than editing their settings files. Only
// `aw company` calls this.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// TypeScript in a source checkout, compiled JavaScript in an installed package.
const SCRIPT = import.meta.url.endsWith('.ts') ? '../mcp.ts' : '../mcp.js';
export const MCP_SCRIPT = fileURLToPath(new URL(SCRIPT, import.meta.url));
export const MCP_NAME = 'agentwatch';

interface Tool {
  label: string;
  command: string;
  add: string[];
  remove: string[];
  get: string[];
}

/** "args" style: node runs the script directly, with no shell in between, on every system. */
const server = () => ['--', process.execPath, MCP_SCRIPT];

export const TOOLS: Tool[] = [
  {
    label: 'Claude Code',
    command: 'claude',
    add: ['mcp', 'add', '--scope', 'user', MCP_NAME, ...server()],
    remove: ['mcp', 'remove', '--scope', 'user', MCP_NAME],
    get: ['mcp', 'get', MCP_NAME],
  },
  {
    label: 'Codex',
    command: 'codex',
    add: ['mcp', 'add', MCP_NAME, ...server()],
    remove: ['mcp', 'remove', MCP_NAME],
    get: ['mcp', 'get', MCP_NAME],
  },
];

/**
 * What to add to the command of an agent AgentWatch starts for a role, so it has the company tools
 * even where `aw company install` was never run.
 */
export function companyArgs(command: string, dir: string, platform = process.platform): string[] {
  if (command === 'claude') {
    // A file, not text on the command line, so no shell's quoting can spoil it.
    const file = path.join(dir, 'mcp.json');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { [MCP_NAME]: { command: process.execPath, args: [MCP_SCRIPT] } } }), { mode: 0o600 });
    // Joined with "=", or it would take the words that follow as more files.
    return [`--mcp-config=${file}`];
  }
  // Codex takes TOML values, whose quotes Windows' command launcher would mangle.
  if (command !== 'codex' || platform === 'win32') return [];
  const set = (key: string, value: unknown) => ['-c', `mcp_servers.${MCP_NAME}.${key}=${JSON.stringify(value)}`];
  return [...set('command', process.execPath), ...set('args', [MCP_SCRIPT])];
}

/**
 * The message hooks run in the background and wake Claude. A Claude Code that does not know how
 * would run them in the foreground and stall at the end of every turn, so they are only added to a
 * version they were tested on, or a newer one.
 */
export const WAKE_SINCE = '2.1.339';

export function canBeWoken(version: string): boolean {
  const parts = (v: string) => v.match(/\d+/g)?.slice(0, 3).map(Number) ?? [];
  const [have, need] = [parts(version), parts(WAKE_SINCE)];
  if (have.length < 3) return false;
  const at = need.findIndex((n, i) => have[i] !== n);
  return at === -1 || have[at]! > need[at]!;
}

export function claudeVersion(): string {
  return String(run('claude', ['--version']).stdout ?? '').trim();
}

export interface Outcome {
  tool: string;
  ok: boolean;
  /** Not installed on this computer. */
  missing?: boolean;
  detail?: string;
}

function run(command: string, args: string[]) {
  // On Windows both tools are .cmd launchers, which need a shell to start.
  return spawnSync(command, args, { encoding: 'utf8', timeout: 60_000, shell: process.platform === 'win32' });
}

function outcome(tool: Tool, args: string[], okWhen: (status: number | null) => boolean): Outcome {
  const result = run(tool.command, args);
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { tool: tool.label, ok: false, missing: true };
  const detail = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().split('\n').slice(-3).join('\n');
  return { tool: tool.label, ok: okWhen(result.status), detail };
}

export function companyStatus(): Outcome[] {
  return TOOLS.map((t) => outcome(t, t.get, (s) => s === 0));
}

export function setCompany(install: boolean): Outcome[] {
  return TOOLS.map((t) => {
    // Remove first, so installing again from another folder points at the right script.
    const removed = outcome(t, t.remove, () => true);
    if (removed.missing || !install) return { ...removed, ok: !removed.missing };
    return outcome(t, t.add, (s) => s === 0);
  });
}
