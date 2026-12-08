// Registers AgentWatch's MCP server, `aw mcp`, with Claude Code and Codex, using each tool's own
// `mcp add` and `mcp remove` commands rather than editing their settings files. Only
// `aw company` calls this.

import { spawnSync } from 'node:child_process';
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
