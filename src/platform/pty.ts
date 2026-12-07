// Pseudo-terminals on every system. The platform differences of starting a program live here.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as pty from 'node-pty';

export interface PtyOptions {
  command: string;
  args: string[];
  cwd: string;
  cols: number;
  rows: number;
}

export interface Pty {
  pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  /** Ask it to close; `force` for one that ignored that. */
  kill(force?: boolean): void;
  onData(fn: (data: string) => void): void;
  onExit(fn: (code: number) => void): void;
}

/**
 * Claude Code sets these in its own shells. If AgentWatch was started from one, a new agent
 * must not think it is a child of that session: it would, for one, stop saving its transcript.
 * Settings the user chose (CLAUDE_CONFIG_DIR, CLAUDE_CODE_USE_BEDROCK and the like) are kept.
 */
const SESSION_MARKERS = [
  'CLAUDECODE',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SSE_PORT',
];

function childEnv(): Record<string, string> {
  const env = { ...process.env, TERM: 'xterm-256color' } as Record<string, string>;
  for (const name of SESSION_MARKERS) delete env[name];
  return env;
}

/** Find a program the way a Windows shell would, trying each PATHEXT ending. */
export function findOnWindows(command: string, env: Record<string, string | undefined>, exists = fs.existsSync): string {
  const endings = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';');
  const hasDir = /[\\/]/.test(command);
  const dirs = hasDir ? [''] : (env.Path ?? env.PATH ?? '').split(';').filter(Boolean);
  const names = path.win32.extname(command) ? [command] : endings.map((e) => command + e.toLowerCase());
  for (const dir of dirs) {
    for (const name of names) {
      const full = dir ? path.win32.join(dir, name) : name;
      if (exists(full)) return full;
    }
  }
  throw new Error(`command not found: ${command}`);
}

/** Where a command would be found, or undefined. */
export function findOnPath(command: string): string | undefined {
  if (process.platform === 'win32') {
    try {
      return findOnWindows(command, process.env);
    } catch {
      return undefined;
    }
  }
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  return dirs.map((dir) => path.join(dir, command)).find((file) => fs.existsSync(file));
}

/** npm installs tools as .cmd files, which only cmd.exe can run, and cmd.exe reinterprets arguments. */
function resolveSpawn(command: string, args: string[]): [string, string[]] {
  if (process.platform !== 'win32') return [command, args];
  const file = findOnWindows(command, process.env);
  if (!/\.(cmd|bat)$/i.test(file)) return [file, args];
  const unsafe = args.find((a) => /[&|<>^%!"\r\n]/.test(a));
  if (unsafe !== undefined) throw new Error(`argument cannot be passed safely to a Windows script: ${unsafe}`);
  return [process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', file, ...args]];
}

let helperChecked = false;

/** node-pty ships its macOS helper without the execute bit, and every spawn then fails. */
function fixMacHelper(): void {
  if (helperChecked || process.platform !== 'darwin') return;
  helperChecked = true;
  const root = path.dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
  const helper = path.join(root, 'prebuilds', `darwin-${process.arch}`, 'spawn-helper');
  try {
    fs.chmodSync(helper, 0o755);
  } catch {
    // Built from source instead: that copy is already executable.
  }
}

/**
 * node-pty closes a Windows terminal by starting a helper that lists its processes. The helper
 * crashes when the program has already gone, printing a trace and then, five seconds later,
 * killing a process ID that may belong to something else by now. So the list is skipped and
 * Windows is asked to end the process tree instead.
 */
function windowsCloser(proc: pty.IPty): { close(): void; exited(): void } {
  let running = true;
  let closed = false;
  const close = () => {
    if (running) {
      spawnSync('taskkill', ['/pid', String(proc.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    }
    if (closed) return;
    closed = true;
    const agent = (proc as unknown as { _agent?: { _getConsoleProcessList?: () => Promise<number[]> } })._agent;
    if (agent) agent._getConsoleProcessList = () => Promise.resolve([]);
    proc.kill();
  };
  return {
    close,
    exited: () => {
      running = false;
      close(); // lets go of the thread node-pty reads the terminal with
    },
  };
}

export function spawnPty(opts: PtyOptions): Pty {
  fixMacHelper();
  const [file, args] = resolveSpawn(opts.command, opts.args);
  const proc = pty.spawn(file, args, {
    name: 'xterm-256color',
    cwd: opts.cwd,
    cols: opts.cols,
    rows: opts.rows,
    env: childEnv(),
  });
  const windows = process.platform === 'win32' ? windowsCloser(proc) : undefined;
  if (windows) proc.onExit(() => windows.exited());
  return {
    pid: proc.pid,
    write: (data) => proc.write(data),
    resize: (cols, rows) => proc.resize(cols, rows),
    kill: (force) => {
      try {
        // Windows has no signals: the whole console is closed there.
        if (windows) windows.close();
        else proc.kill(force ? 'SIGKILL' : 'SIGHUP');
      } catch {
        // Already gone.
      }
    },
    onData: (fn) => void proc.onData(fn),
    onExit: (fn) => void proc.onExit(({ exitCode }) => fn(exitCode)),
  };
}
