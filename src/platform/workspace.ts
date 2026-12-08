// The file and command tools a local model gets. Files stay inside the agent's folder, links
// included. Whether a call needs your yes is decided by the caller, with the same rules as Claude.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_FILE = 2 * 1024 * 1024;
const MAX_OUTPUT = 6000;
const MAX_ENTRIES = 200;
const MAX_MATCHES = 40;
const MAX_SEARCHED = 2000;
const MAX_SEARCHED_FILE = 500 * 1024;
const COMMAND_MS = 2 * 60_000;
const SKIPPED = new Set(['node_modules', 'vendor', 'target', 'dist', 'build']);

export class WorkspaceError extends Error {}

const text = (description: string) => ({ type: 'string', description });
const tool = (name: string, description: string, properties: object, required: string[]) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required },
});

export const WORKSPACE_TOOLS = [
  tool('list_files', 'List a folder of your project.', { path: text('Folder, relative to your project. Leave out for the project itself.') }, []),
  tool('read_file', 'Read a text file of your project.', { path: text('The file.'), from_line: { type: 'integer', description: 'Start at this line.' } }, ['path']),
  tool('search_files', 'Find the lines of your project that contain some text.', { text: text('What to look for.'), path: text('Folder to look in.') }, ['text']),
  tool('write_file', 'Create a file or replace all of it. Your user is asked first.', { path: text('The file.'), content: text('Everything the file should hold.') }, ['path', 'content']),
  tool('edit_file', 'Replace one passage of a file. Your user is asked first.', { path: text('The file.'), old_text: text('The passage as it is now. It must occur exactly once.'), new_text: text('What to put there.') }, ['path', 'old_text', 'new_text']),
  tool('run_command', 'Run a shell command in your project folder. Your user is asked first.', { command: text('The command.') }, ['command']),
];

export const isWorkspaceTool = (name: string) => WORKSPACE_TOOLS.some((t) => t.name === name);

/** A call that is ready to run. `tool` and `input` are what the rules are checked against. */
export interface Prepared {
  /** The Claude Code tool this is like. */
  tool: 'Read' | 'Write' | 'Edit' | 'Bash' | 'PowerShell';
  input: Record<string, unknown>;
  /** Inside a hidden file or folder, such as .env or .git. */
  hidden?: boolean;
  /** What you are shown when asked. */
  detail?: string;
  run(signal: AbortSignal): Promise<string>;
}

export interface Workspace {
  root: string;
  /** Folders no agent may look into, such as AgentWatch's own. */
  forbidden?: string[];
  /** May a search look inside this file without asking you? */
  searchable?: (file: string) => boolean;
}

const within = (folder: string, file: string) => {
  const rel = path.relative(folder, file);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/** The real file behind a path the model gave, which must be inside the folder. */
async function locate(space: Workspace, given: unknown): Promise<{ file: string; shown: string; hidden: boolean }> {
  if (typeof given !== 'string' || given.includes('\0')) throw new WorkspaceError('say which path');
  const root = await fs.realpath(space.root);
  let existing = path.resolve(root, given || '.');
  const missing: string[] = [];
  while (!(await fs.lstat(existing).catch(() => undefined))) {
    if (existing === path.dirname(existing)) break;
    missing.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  // A link that leads nowhere would be followed on writing, so it is refused.
  const real = await fs.realpath(existing).catch(() => {
    throw new WorkspaceError('that path is a broken link');
  });
  const file = path.join(real, ...missing);
  if (!within(root, file)) throw new WorkspaceError('that is outside your project folder');
  const own = file.split(path.sep).some((part) => part.toLowerCase() === '.agentwatch');
  // Compared as real folders, in case one is reached through a link.
  const kept = await Promise.all((space.forbidden ?? []).map((folder) => fs.realpath(folder).catch(() => path.resolve(folder))));
  if (own || kept.some((folder) => within(folder, file))) throw new WorkspaceError('that folder is not for agents');
  const shown = path.relative(root, file) || '.';
  return { file, shown, hidden: shown.split(path.sep).some((part) => part.length > 1 && part.startsWith('.')) };
}

async function readText(file: string): Promise<string> {
  const info = await fs.stat(file);
  if (!info.isFile()) throw new WorkspaceError('that is not a file');
  if (info.size > MAX_FILE) throw new WorkspaceError('that file is too large to read');
  const data = await fs.readFile(file);
  if (data.includes(0)) throw new WorkspaceError('that is not a text file');
  return data.toString('utf8');
}

function page(content: string, from: number): string {
  const lines = content.split('\n');
  const out: string[] = [];
  let size = 0;
  let at = Math.max(0, from - 1);
  for (; at < lines.length; at++) {
    const line = `${at + 1}\t${lines[at]!.slice(0, 500)}`;
    if (size + line.length > MAX_OUTPUT && out.length) break;
    out.push(line);
    size += line.length + 1;
  }
  if (at < lines.length) out.push(`(${lines.length - at} more lines: call read_file with from_line ${at + 1})`);
  return out.join('\n') || '(nothing there)';
}

async function search(space: Workspace, folder: string, wanted: string, signal: AbortSignal): Promise<string> {
  const needle = wanted.toLowerCase();
  const root = await fs.realpath(space.root);
  const found: string[] = [];
  const queue = [folder];
  let seen = 0;
  while (queue.length && found.length < MAX_MATCHES && seen < MAX_SEARCHED && !signal.aborted) {
    const dir = queue.shift()!;
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      // Links are not followed: they could lead anywhere.
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED.has(entry.name)) queue.push(file);
        continue;
      }
      if (found.length >= MAX_MATCHES || seen++ >= MAX_SEARCHED) break;
      if (space.searchable && !space.searchable(file)) continue;
      const info = await fs.stat(file).catch(() => undefined);
      if (!info?.isFile() || info.size > MAX_SEARCHED_FILE) continue;
      const content = await readText(file).catch(() => '');
      for (const [i, line] of content.split('\n').entries()) {
        if (!line.toLowerCase().includes(needle)) continue;
        found.push(`${path.relative(root, file)}:${i + 1}: ${line.trim().slice(0, 200)}`);
        if (found.length >= MAX_MATCHES) break;
      }
    }
  }
  return found.join('\n').slice(0, MAX_OUTPUT) || 'Nothing found.';
}

function runCommand(command: string, cwd: string, signal: AbortSignal): Promise<string> {
  const windows = process.platform === 'win32';
  const child = spawn(windows ? 'powershell.exe' : '/bin/sh', windows ? ['-NoProfile', '-Command', command] : ['-c', command], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Its own group, so whatever it starts can be stopped with it.
    detached: !windows,
    windowsHide: true,
  });
  let output = '';
  const collect = (chunk: Buffer) => (output = (output + chunk.toString('utf8')).slice(-MAX_OUTPUT));
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const kill = () => {
    try {
      if (windows) spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
      else process.kill(-child.pid!, 'SIGKILL');
    } catch {
      // Already gone.
    }
  };
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    kill();
  }, COMMAND_MS);
  signal.addEventListener('abort', kill);
  return new Promise((resolve) => {
    const done = (end: string) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
      resolve(`${output.trimEnd()}\n(${late ? 'stopped after two minutes' : end})`.trim());
    };
    child.on('error', (err) => done(`could not run: ${err.message}`));
    child.on('close', (code) => done(code === null ? 'stopped' : `exit code ${code}`));
  });
}

/** Checks a call and works out what it touches, before anyone is asked about it. */
export async function prepare(name: string, args: Record<string, unknown>, space: Workspace): Promise<Prepared> {
  if (name === 'run_command') {
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    if (!command) throw new WorkspaceError('say which command');
    const root = await fs.realpath(space.root);
    return {
      tool: process.platform === 'win32' ? 'PowerShell' : 'Bash',
      input: { command },
      run: (signal) => runCommand(command, root, signal),
    };
  }

  const wanted = args.path === undefined && (name === 'list_files' || name === 'search_files') ? '.' : args.path;
  const { file, shown, hidden } = await locate(space, wanted);
  const reading = { tool: 'Read' as const, input: { file_path: file }, hidden };

  if (name === 'list_files') {
    return {
      ...reading,
      run: async () => {
        const entries = await fs.readdir(file, { withFileTypes: true });
        const names = entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort();
        const more = names.length > MAX_ENTRIES ? `\n(${names.length - MAX_ENTRIES} more)` : '';
        return names.slice(0, MAX_ENTRIES).join('\n') + more || '(empty)';
      },
    };
  }
  if (name === 'read_file') {
    const from = Number.isInteger(args.from_line) ? (args.from_line as number) : 1;
    return { ...reading, run: async () => page(await readText(file), from) };
  }
  if (name === 'search_files') {
    const needle = typeof args.text === 'string' ? args.text : '';
    if (!needle) throw new WorkspaceError('say what to look for');
    return { ...reading, run: (signal) => search(space, file, needle, signal) };
  }
  if (name === 'write_file') {
    const content = args.content;
    if (typeof content !== 'string') throw new WorkspaceError('say what to write');
    return {
      tool: 'Write',
      input: { file_path: file, content },
      hidden,
      detail: `${file}\n\n${content}`,
      run: async () => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, content);
        return `Wrote ${shown}.`;
      },
    };
  }
  if (name === 'edit_file') {
    const { old_text: before, new_text: after } = args;
    if (typeof before !== 'string' || !before || typeof after !== 'string') throw new WorkspaceError('give old_text and new_text');
    const changed = async () => {
      const content = await readText(file);
      const parts = content.split(before);
      if (parts.length === 1) throw new WorkspaceError('old_text is not in the file: read it again and copy the passage exactly');
      if (parts.length > 2) throw new WorkspaceError('old_text occurs more than once: include more of the lines around it');
      return parts.join(after);
    };
    await changed(); // so a passage that is not there is not put to you
    return {
      tool: 'Edit',
      input: { file_path: file, old_string: before, new_string: after },
      hidden,
      detail: `${file}\n\n--- now ---\n${before}\n\n--- after ---\n${after}`,
      run: async () => {
        await fs.writeFile(file, await changed());
        return `Changed ${shown}.`;
      },
    };
  }
  throw new WorkspaceError(`there is no tool called ${name}`);
}
