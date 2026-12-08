// Gives Antigravity the company tools, and a hook that tells it of mail as a turn ends, by adding
// one entry named "agentwatch" to each of two files in its global settings folder. Antigravity has
// no command here to do it with. Only `aw company` writes these; everything else is left as it was.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOOK_SCRIPT } from './claude-hooks.ts';
import { MCP_NAME, MCP_SCRIPT } from './company-mcp.ts';

/** What the hook program is told it is running as. */
export const STOP_HOOK = 'antigravity-stop';

export const antigravityRoot = () => path.join(os.homedir(), '.gemini');

const mcpFile = (root: string) => path.join(root, 'config', 'mcp_config.json');
const hooksFile = (root: string) => path.join(root, 'config', 'hooks.json');

export const antigravityPresent = (root = antigravityRoot()) =>
  ['antigravity-ide', 'antigravity'].some((name) => fs.existsSync(path.join(root, name)));

function read(file: string): Record<string, any> {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Reported below.
  }
  throw new Error(`${file} is not valid JSON; nothing was changed`);
}

function write(file: string, value: object): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const before = fs.statSync(file, { throwIfNoEntry: false });
  if (before) fs.copyFileSync(file, `${file}.before-agentwatch`);
  // Beside it and swapped in, so it is never read half written. It may hold keys: keep who can read it.
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2) + '\n', { mode: before ? before.mode & 0o777 : 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

/** Antigravity runs a hook's command through the shell. */
function quoted(text: string): string {
  return process.platform === 'win32' ? `"${text}"` : `'${text.replaceAll("'", `'\\''`)}'`;
}

export function setAntigravity(install: boolean, root = antigravityRoot()): void {
  // Read both before writing either, so a damaged file stops it all.
  const mcp = read(mcpFile(root));
  const hooks = read(hooksFile(root));

  if (install) {
    mcp.mcpServers = { ...mcp.mcpServers, [MCP_NAME]: { command: process.execPath, args: [MCP_SCRIPT] } };
    const command = `${quoted(process.execPath)} ${quoted(HOOK_SCRIPT)} ${STOP_HOOK}`;
    hooks[MCP_NAME] = { Stop: [{ type: 'command', command, timeout: 10 }] };
    write(mcpFile(root), mcp);
    write(hooksFile(root), hooks);
    return;
  }
  if (mcp.mcpServers && MCP_NAME in mcp.mcpServers) {
    delete mcp.mcpServers[MCP_NAME];
    write(mcpFile(root), mcp);
  }
  if (MCP_NAME in hooks) {
    delete hooks[MCP_NAME];
    write(hooksFile(root), hooks);
  }
}

export function antigravityStatus(root = antigravityRoot()): { tools: boolean; hook: boolean } {
  const has = (value: () => unknown) => {
    try {
      return !!value();
    } catch {
      return false;
    }
  };
  return {
    tools: has(() => read(mcpFile(root)).mcpServers?.[MCP_NAME]),
    hook: has(() => read(hooksFile(root))[MCP_NAME]?.Stop?.length),
  };
}
