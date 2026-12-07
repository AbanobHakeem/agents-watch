// Slash commands an agent understands, for completing them in the message box: each tool's
// well-known built-in ones, plus the custom commands and skills found on disk.
// Only names and one-line descriptions are read.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface SlashCommand {
  name: string;
  description: string;
  /** Where it comes from: the tool itself, your own folder, or the project. */
  from: 'built-in' | 'yours' | 'project';
}

const CLAUDE: [string, string][] = [
  ['add-dir', 'Add another folder it can work in'],
  ['agents', 'Manage subagents'],
  ['clear', 'Start a fresh conversation'],
  ['compact', 'Summarise the conversation to free up context'],
  ['config', 'Open settings'],
  ['context', 'Show what fills the context window'],
  ['cost', 'Show what this session has cost'],
  ['doctor', 'Check the installation'],
  ['exit', 'Quit'],
  ['export', 'Export the conversation'],
  ['help', 'List commands'],
  ['hooks', 'Manage hooks'],
  ['ide', 'Connect to an editor'],
  ['init', 'Write a CLAUDE.md for this project'],
  ['login', 'Sign in'],
  ['logout', 'Sign out'],
  ['mcp', 'Manage MCP servers'],
  ['memory', 'Edit memory files'],
  ['model', 'Pick the model'],
  ['permissions', 'Manage what it may do without asking'],
  ['plugin', 'Manage plugins'],
  ['pr-comments', 'Show the comments on a pull request'],
  ['release-notes', 'What is new in this version'],
  ['remote-control', 'Continue this session from claude.ai or your phone'],
  ['resume', 'Go back to an earlier conversation'],
  ['review', 'Review a pull request'],
  ['rewind', 'Go back to an earlier point in this conversation'],
  ['security-review', 'Review the pending changes for security problems'],
  ['status', 'Show version, model and account'],
  ['statusline', 'Set up the status line'],
  ['terminal-setup', 'Set up Shift+Enter for new lines'],
  ['todos', 'Show the current to-do list'],
  ['usage', 'Show plan usage and limits'],
  ['vim', 'Switch Vim keys on or off'],
];

const CODEX: [string, string][] = [
  ['approvals', 'Choose what it may do without asking'],
  ['compact', 'Summarise the conversation to free up context'],
  ['diff', 'Show the changes, including new files'],
  ['init', 'Write an AGENTS.md for this project'],
  ['logout', 'Sign out'],
  ['mcp', 'List MCP tools'],
  ['mention', 'Mention a file'],
  ['model', 'Pick the model and reasoning effort'],
  ['new', 'Start a new conversation'],
  ['quit', 'Quit'],
  ['review', 'Review the current changes'],
  ['status', 'Show the session settings and token use'],
];

const builtIn = (list: [string, string][]): SlashCommand[] =>
  list.map(([name, description]) => ({ name, description, from: 'built-in' }));

/** The description from a Markdown file's front matter, else its first line of text. */
export function describe(text: string): string {
  const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const line = front?.[1]?.match(/^description:\s*["']?(.+?)["']?\s*$/m)?.[1];
  const first = (front ? text.slice(front[0].length) : text).split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean);
  const words = (line ?? first ?? '').replace(/\s+/g, ' ');
  return words.length > 100 ? `${words.slice(0, 99)}…` : words;
}

async function readHead(file: string): Promise<string> {
  const handle = await fs.open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096), 0, 4096, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/** `commands/frontend/build.md` is `/frontend:build`. */
async function commandFiles(dir: string, from: SlashCommand['from'], prefix = '', depth = 0): Promise<SlashCommand[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const found: SlashCommand[] = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const file = path.join(dir, e.name);
    if (e.isDirectory() && depth < 2) found.push(...(await commandFiles(file, from, `${prefix}${e.name}:`, depth + 1)));
    else if (e.isFile() && e.name.endsWith('.md')) {
      found.push({ name: prefix + e.name.slice(0, -3), description: describe(await readHead(file).catch(() => '')), from });
    }
  }
  return found;
}

/** Skills are folders with a SKILL.md; their name is the folder's unless the file says otherwise. */
async function skills(dir: string, from: SlashCommand['from']): Promise<SlashCommand[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const found: SlashCommand[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const text = await readHead(path.join(dir, e.name, 'SKILL.md')).catch(() => undefined);
    if (text === undefined) continue;
    const named = text.match(/^---[\s\S]*?^name:\s*["']?([\w:.-]+)/m)?.[1];
    found.push({ name: named ?? e.name, description: describe(text), from });
  }
  return found;
}

export async function listCommands(source: string, cwd: string | undefined, home = os.homedir()): Promise<SlashCommand[]> {
  let all: SlashCommand[] = [];
  if (source === 'claude') {
    const project = cwd ? path.join(cwd, '.claude') : undefined;
    all = [
      ...(project ? await commandFiles(path.join(project, 'commands'), 'project') : []),
      ...(project ? await skills(path.join(project, 'skills'), 'project') : []),
      ...(await commandFiles(path.join(home, '.claude', 'commands'), 'yours')),
      ...(await skills(path.join(home, '.claude', 'skills'), 'yours')),
      ...builtIn(CLAUDE),
    ];
  } else if (source === 'codex') {
    const prompts = await commandFiles(path.join(home, '.codex', 'prompts'), 'yours');
    all = [...prompts.map((p) => ({ ...p, name: `prompts:${p.name}` })), ...builtIn(CODEX)];
  }
  // The first of each name wins: a project's command over yours, yours over a built-in one.
  const seen = new Set<string>();
  return all.filter((c) => !seen.has(c.name) && seen.add(c.name)).sort((a, b) => a.name.localeCompare(b.name));
}
