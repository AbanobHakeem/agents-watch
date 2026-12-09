#!/usr/bin/env node
// `aw`: start an agent inside AgentWatch and use it from this terminal as usual.
// The agent belongs to the service, so closing this window does not stop it.

import http from 'node:http';
import { COMPANY_HOOKS, hooksInstalled, settingsFile, setHooks } from './platform/claude-hooks.ts';
import { antigravityPresent, antigravityRoot, antigravityStatus, setAntigravity } from './platform/antigravity-config.ts';
import { canBeWoken, claudeVersion, companyStatus, MCP_NAME, setCompany, WAKE_SINCE } from './platform/company-mcp.ts';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readServiceFile, serviceFilePath, type ServiceFile } from './platform/runtime.ts';
import { AW_SCRIPT, installLauncher, uninstallLauncher } from './platform/window.ts';

const DETACH = '\x1d'; // Ctrl+]

const NOT_RUNNING = 'AgentWatch is not running. Start it with: aw start';

const USAGE = `Usage:
  aw start [--phone [address]]             run AgentWatch; --phone lets paired phones connect (or turn it on from the page)
  aw app                                   open AgentWatch in its own window, starting it if needed
  aw app install | uninstall               add AgentWatch to your app menu (Linux)
  aw stop                                  stop AgentWatch and the agents it started
  aw doctor                                check what works on this computer
  aw run [--role <name>] [--function <name>] [--parent <agent id>] <command> [arguments...]
  aw ls
  aw attach <terminal id>
  aw hooks install | uninstall | status    approve Claude's actions from the page
  aw company install | uninstall | status  give Claude Code, Codex and Antigravity the company tools (roles, messages, memory)
  aw mcp                                   the company's MCP server; agents start it themselves

Examples:
  aw run claude
  aw run --role reviewer codex
  aw run --function support claude       listed under "support", not under its folder

While attached, Ctrl+] leaves the agent running and returns to your shell.`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function request(service: ServiceFile, method: string, pathname: string, body?: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${service.adminToken}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const req = http.request(new URL(pathname, service.url), { method, headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        const data = JSON.parse(text || '{}');
        if ((res.statusCode ?? 500) >= 400) reject(new Error(data.error ?? `HTTP ${res.statusCode}`));
        else resolve(data);
      });
    });
    req.on('error', () => reject(new Error(NOT_RUNNING)));
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const size = () => ({ cols: process.stdout.columns || 100, rows: process.stdout.rows || 30 });

function attach(service: ServiceFile, id: string): void {
  let pending = '';
  let sending = false;

  // One request at a time, so keystrokes arrive in the order they were typed.
  const flush = async () => {
    if (sending) return;
    sending = true;
    while (pending) {
      const data = pending.slice(0, 16_000);
      pending = pending.slice(data.length);
      await request(service, 'POST', `/api/terminals/${id}/input`, { data }).catch(() => {});
    }
    sending = false;
  };

  const resize = () => void request(service, 'POST', `/api/terminals/${id}/resize`, size()).catch(() => {});

  const restore = () => {
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
  };
  const leave = (code: number, message: string) => {
    restore();
    // Undo modes the agent's screen may have left on in this terminal.
    process.stdout.write('\x1b[?2004l\x1b[?1049l\x1b[?25h\x1b[?1000l\x1b[?1006l\x1b[<u');
    console.log(`\n[aw] ${message}`);
    process.exit(code);
  };

  const url = new URL(`/api/terminals/${id}/stream`, service.url);
  const req = http.request(url, { headers: { Authorization: `Bearer ${service.adminToken}` } }, (res) => {
    if (res.statusCode !== 200) leave(1, 'no such terminal');
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (data: string) => {
      if (data === DETACH) leave(0, `detached. The agent keeps running: aw attach ${id}`);
      pending += data;
      void flush();
    });
    process.stdout.on('resize', resize);
    resize();

    let buffer = '';
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const type = block.match(/^event: (.*)$/m)?.[1];
        const raw = block.match(/^data: (.*)$/m)?.[1];
        if (!type || raw === undefined) continue;
        const data = JSON.parse(raw);
        if (type === 'replay') process.stdout.write(data.data);
        else if (type === 'data') process.stdout.write(data);
        else if (type === 'exit') leave(data.code, `exited with code ${data.code}`);
      }
    });
    res.on('end', () => leave(1, 'AgentWatch stopped'));
  });
  req.on('error', () => leave(1, 'lost the connection to AgentWatch'));
  req.end();
}

function hooks(action: string | undefined): void {
  const file = settingsFile();
  if (action === 'status') return console.log(`${hooksInstalled() ? 'installed' : 'not installed'} (${file})`);
  if (action !== 'install' && action !== 'uninstall') fail(USAGE);
  setHooks(action === 'install');
  console.log(`${action === 'install' ? 'Added' : 'Removed'} AgentWatch's hooks in ${file}`);
  console.log(`The previous version is saved as ${file}.before-agentwatch`);
}

/** Antigravity has no command for this, so its two settings files are edited. */
function antigravity(action: 'install' | 'uninstall' | 'status'): void {
  if (!antigravityPresent()) return void console.log('Antigravity: not installed on this computer');
  try {
    if (action === 'status') {
      const has = antigravityStatus();
      console.log(`Antigravity: ${has.tools ? 'has' : 'does not have'} the company tools; message hook ${has.hook ? 'installed' : 'not installed'}`);
      return;
    }
    setAntigravity(action === 'install');
    console.log(
      action === 'install'
        ? `Antigravity: added the "${MCP_NAME}" MCP server and message hook in ${path.join(antigravityRoot(), 'config')}. Reload its window, or restart it.`
        : `Antigravity: removed the "${MCP_NAME}" MCP server and message hook`,
    );
  } catch (err) {
    console.log(`Antigravity: ${(err as Error).message}`);
  }
}

function company(action: string | undefined): void {
  if (action !== 'install' && action !== 'uninstall' && action !== 'status') fail(USAGE);
  const results = action === 'status' ? companyStatus() : setCompany(action === 'install');
  for (const r of results) {
    if (r.missing) console.log(`${r.tool}: not installed on this computer`);
    else if (action === 'status') console.log(`${r.tool}: ${r.ok ? 'has' : 'does not have'} the company tools`);
    else if (!r.ok) console.log(`${r.tool}: could not ${action} them:\n  ${r.detail?.replace(/\n/g, '\n  ')}`);
    else console.log(`${r.tool}: ${action === 'install' ? `added the "${MCP_NAME}" MCP server` : `removed the "${MCP_NAME}" MCP server`}`);
  }
  antigravity(action);
  // The hooks that let a colleague's message reach a Claude session started anywhere.
  const claude = results.find((r) => r.tool === 'Claude Code');
  if (action === 'status') {
    console.log(`Claude Code message hooks: ${hooksInstalled(settingsFile(), COMPANY_HOOKS) ? 'installed' : 'not installed'}`);
  } else if (action === 'install' && claude?.ok && !canBeWoken(claudeVersion())) {
    setHooks(false, settingsFile(), COMPANY_HOOKS);
    console.log(`Claude Code: no message hooks, they need version ${WAKE_SINCE} or newer. Update it and install again.`);
  } else if (!claude?.missing && (claude?.ok || action === 'uninstall')) {
    setHooks(action === 'install', settingsFile(), COMPANY_HOOKS);
    console.log(`Claude Code: ${action === 'install' ? 'added' : 'removed'} the message hooks in ${settingsFile()}`);
  }
  if (action === 'install') console.log('Sessions started from now on have the tools. Ones already open need restarting.');
}

/** Opens a window on the running service, or starts the service in the background with one. */
async function app(action?: string): Promise<void> {
  if (action === 'install' || action === 'uninstall') {
    if (process.platform !== 'linux') fail('The app menu entry is for Linux. Elsewhere, run: aw app');
    const entry = action === 'install' ? installLauncher() : uninstallLauncher();
    console.log(action === 'install' ? `Added AgentWatch to your app menu (${entry}).` : `Removed ${entry}.`);
    return;
  }
  if (action) fail(USAGE);
  const service = readServiceFile();
  if (service) {
    try {
      await request(service, 'POST', '/api/window', {});
      return;
    } catch (err) {
      if ((err as Error).message !== NOT_RUNNING) fail((err as Error).message);
    }
  }
  // Not running: start it on its own, so closing the window or this terminal leaves it running.
  const log = path.join(path.dirname(serviceFilePath()), 'app.log');
  fs.mkdirSync(path.dirname(log), { recursive: true, mode: 0o700 });
  const out = fs.openSync(log, 'a', 0o600);
  const child = spawn(process.execPath, [AW_SCRIPT, 'start', '--app'], { detached: true, stdio: ['ignore', out, out] });
  child.unref();
  console.log(`Starting AgentWatch in the background. Its output goes to ${log}. Stop it with: aw stop`);
}

function stop(): void {
  const service = readServiceFile() ?? fail('AgentWatch is not running.');
  try {
    process.kill(service.pid, 'SIGTERM');
    console.log('Stopping AgentWatch.');
  } catch {
    fs.rmSync(serviceFilePath(), { force: true }); // left behind by a crash
    console.log('AgentWatch was not running.');
  }
}

async function main(argv: string[]): Promise<void> {
  const [verb, ...rest] = argv;
  if (!verb || verb === '--help' || verb === '-h') return console.log(USAGE);
  if (verb === 'hooks') return hooks(rest[0]);
  if (verb === 'company') return company(rest[0]);
  if (verb === 'mcp') return void (await import('./mcp.ts'));
  // Loaded only when asked for: starting the service is a side effect of loading it.
  if (verb === 'start') return void (await import('./main.ts'));
  if (verb === 'doctor') return (await import('./doctor.ts')).doctor();
  if (verb === 'app') return app(rest[0]);
  if (verb === 'stop') return stop();
  const service = readServiceFile() ?? fail(NOT_RUNNING);

  if (verb === 'ls') {
    const list = await request(service, 'GET', '/api/terminals');
    for (const t of list) {
      console.log(`${t.id}  ${t.exitCode === undefined ? 'running' : 'exited '}  ${t.command}  ${t.cwd}`);
    }
    if (!list.length) console.log('No agents were started through AgentWatch.');
    return;
  }

  if (verb === 'attach') return attach(service, rest[0] ?? fail(USAGE));
  if (verb !== 'run') fail(USAGE);

  const options: Record<string, string> = {};
  while (rest[0]?.startsWith('--')) {
    const name = rest.shift()!.slice(2);
    if (name !== 'role' && name !== 'parent' && name !== 'function') fail(USAGE);
    options[name === 'function' ? 'area' : name] = rest.shift() ?? fail(USAGE);
  }
  const [command, ...args] = rest;
  if (!command) fail(USAGE);
  const terminal = await request(service, 'POST', '/api/terminals', {
    command,
    args,
    cwd: process.cwd(),
    ...size(),
    ...options,
  });
  attach(service, terminal.id);
}

main(process.argv.slice(2)).catch((err) => fail((err as Error).message));
