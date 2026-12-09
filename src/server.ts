// HTTP service for the UI. Locked down from day one (PLAN.md, "Risks"):
//   - listens on 127.0.0.1 only
//   - every API request needs the random token generated at start
//   - anything that acts (POST) needs it in the Authorization header, never in the URL
//   - the page may only start the known agents; arbitrary commands need the `aw` command's token
//   - requests from other origins, or with an unexpected Host header (DNS rebinding), are refused
// Phone access is a second, encrypted listener on a private address, off unless asked for.
// It accepts only paired devices' tokens, and only the few actions listed in PHONE_*.

import { attention } from './core/attention.ts';
import type { Remembered } from './core/remembered.ts';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import qrcode from 'qrcode-generator';
import { Approvals } from './core/approvals.ts';
import { ChartError, type Company, cleanTitle } from './core/company.ts';
import { companyCall } from './core/company-service.ts';
import type { Bus } from './core/bus.ts';
import { startNotes } from './core/briefing.ts';
import { MemoryError, type Memory } from './core/memory.ts';
import { repoRoot } from './platform/repo.ts';
import type { Devices } from './core/devices.ts';
import { isSubagent } from './core/company-calls.ts';
import { type LocalAgents, RunnerError } from './core/runner.ts';
import { handleHook } from './core/hook-handler.ts';
import type { Digests } from './core/digests.ts';
import type { Hiring } from './core/hiring.ts';
import { HIRE_PROMPT } from './core/notices.ts';
export { HIRE_PROMPT };
import { STAGES, type Stage } from './core/roles.ts';
import type { Tasks } from './core/tasks.ts';
import { DEFAULT_RULES, type Rule } from './core/rules.ts';
import type { Store } from './core/store.ts';
import { cleanMessage, type Terminal, type Terminals, type Position } from './core/terminals.ts';
import type { Agent } from './core/types.ts';
import type { Certificate } from './platform/certificate.ts';
import { listCommands } from './platform/commands.ts';
import { listFolders } from './platform/folders.ts';
import { sign, signatureMatches } from './platform/hook-signature.ts';

const WEB_DIR = new URL('../web/', import.meta.url);
// Looked up the way Node does it: an installed package may keep its dependencies beside itself.
const packages = createRequire(import.meta.url);
const vendor = (name: string, file: string) =>
  pathToFileURL(path.join(path.dirname(packages.resolve(`${name}/package.json`)), file)).href;
/** How long a company call waits for a session that has only just started to be noticed. */
const IDENTIFY_WAIT_MS = 8_000;
const IDENTIFY_EVERY_MS = 250;
/** Agents the page offers under "New agent". */
const PRESETS = ['claude', 'codex'];
const MAX_QUESTION = 2000;
const MAX_BODY = 64 * 1024;
const MAX_PLAN = 100_000;
const MAX_HOOK_BODY = 1024 * 1024;
const STATIC_FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/icons.js': { file: 'icons.js', type: 'text/javascript; charset=utf-8' },
  '/state.js': { file: 'state.js', type: 'text/javascript; charset=utf-8' },
  '/world.js': { file: 'world.js', type: 'text/javascript; charset=utf-8' },
  '/world-logic.js': { file: 'world-logic.js', type: 'text/javascript; charset=utf-8' },
  '/voice.js': { file: 'voice.js', type: 'text/javascript; charset=utf-8' },
  '/sounds.js': { file: 'sounds.js', type: 'text/javascript; charset=utf-8' },
  '/complete.js': { file: 'complete.js', type: 'text/javascript; charset=utf-8' },
  '/tree.js': { file: 'tree.js', type: 'text/javascript; charset=utf-8' },
  '/chart.js': { file: 'chart.js', type: 'text/javascript; charset=utf-8' },
  '/threads.js': { file: 'threads.js', type: 'text/javascript; charset=utf-8' },
  '/memory.js': { file: 'memory.js', type: 'text/javascript; charset=utf-8' },
  '/notify.js': { file: 'notify.js', type: 'text/javascript; charset=utf-8' },
  '/phone.js': { file: 'phone.js', type: 'text/javascript; charset=utf-8' },
  '/tour.js': { file: 'tour.js', type: 'text/javascript; charset=utf-8' },
  '/icon.svg': { file: 'icon.svg', type: 'image/svg+xml' },
  '/terminal.js': { file: 'terminal.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/vendor/xterm.js': { file: vendor('@xterm/xterm', 'lib/xterm.js'), type: 'text/javascript; charset=utf-8' },
  '/vendor/xterm.css': { file: vendor('@xterm/xterm', 'css/xterm.css'), type: 'text/css; charset=utf-8' },
  '/vendor/addon-fit.js': { file: vendor('@xterm/addon-fit', 'lib/addon-fit.js'), type: 'text/javascript; charset=utf-8' },
};

/** What a paired phone may do. Everything else is refused, whatever is added later. */
const PHONE_GET = /^\/api\/(stream|attention|company|agents|agents\/[^/]+\/(events|plan))$/;
const PHONE_POST = /^\/api\/(push|approvals\/[0-9a-f]+|agents\/[^/]+\/(message|interrupt|stop|name|remove|ask)|tasks)$/;

export interface PhoneOptions {
  /** A private network address of this computer. */
  host: string;
  port: number;
  certificate: Certificate;
  devices: Devices;
  /** The tunnel through the relay, so the phone app reaches this computer from anywhere. */
  tunnel?: { room: string; relay: string; state: () => string };
}

/**
 * The phone app shows the page from a proxy on the phone itself, which reaches this computer
 * directly or through the relay. Only the phone listener accepts it, and only with a paired token.
 */
const PHONE_APP_HOST = /^127\.0\.0\.1:\d{1,5}$/;

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  // The terminal view creates its own styles at run time; scripts stay strictly same-origin.
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
  'Cache-Control': 'no-store',
};

export interface ServerOptions {
  store: Store;
  host?: string;
  port?: number;
  token?: string;
  adminToken?: string;
  /** Turns phone access on and off while running. Without it, only `phone` above decides. */
  phoneControl?: {
    /** Makes the options to listen with, and remembers that it is on. `team` is the relay's team code, when given. */
    enable(team?: string): Promise<PhoneOptions>;
    /** Forgets that it is on, and stops what enable started. */
    disable(): Promise<void>;
    /** Stops what enable started, but stays remembered as on: for when listening failed at start. */
    suspend(): void;
  };
  /** Without it the service only watches. */
  terminals?: Terminals;
  approvals?: Approvals;
  tasks?: Tasks;
  /** Without it nothing outside this computer can connect. */
  phone?: PhoneOptions;
  /** The push relay, when push notifications are on. */
  pushRelay?: string;
  rules?: () => Rule[];
  /** Stop an agent AgentWatch did not start. Returns false when it cannot. */
  stopExternal?: (agent: Agent) => boolean;
  /** Keeps the names you give agents and the ones you remove. Without it they last until the service stops. */
  remembered?: Remembered;
  /** Show the page in its own window, at a link that works once. */
  openWindow?: (link: string) => void;
  /** Roles and reporting lines. Without it there is no company. */
  company?: Company;
  /** Messages between agents. */
  bus?: Bus;
  /** What the company knows. */
  memory?: Memory;
  /** Agents run here on local models. */
  local?: LocalAgents;
  /** Managers starting agents, where you allowed it. */
  hiring?: Hiring;
  /** The work log. */
  digests?: Digests;
  /** Which agent a call to the company tools came from. */
  identify?: (pid: number, thread?: string, call?: { name: string; args: unknown }) => string | undefined | Promise<string | undefined>;
  /** Does this Claude process stay open between turns, so that it can be woken? */
  staysOpen?: (pid: number) => Promise<boolean>;
}

export interface RunningServer {
  url: string;
  token: string;
  adminToken: string;
  /** Where the phone connects, when phone access is on. */
  phoneUrl?: string;
  /** A link to the page that works once, within a minute, so it can be passed to a browser safely. */
  windowLink(): string;
  close(): Promise<void>;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/** How to reopen a conversation in a new terminal, for the tools that can. Subagents cannot. */
export function resumeCommand(agent: Agent): { command: string; args: string[] } | undefined {
  const id = agent.id.match(new RegExp(`^(claude|codex):(${UUID})$`, 'i'));
  if (!id || id[1] !== agent.source) return undefined;
  return agent.source === 'claude' ? { command: 'claude', args: ['--resume', id[2]!] } : { command: 'codex', args: ['resume', id[2]!] };
}

/** Waits up to five seconds for a process to end. */
async function processGone(pid: number): Promise<void> {
  for (let i = 0; i < 25; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function tokensMatch(given: string | null | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  const host = opts.host ?? '127.0.0.1';
  const token = opts.token ?? crypto.randomBytes(32).toString('hex');
  const adminToken = opts.adminToken ?? crypto.randomBytes(32).toString('hex');
  const { store, terminals } = opts;
  let allowedHosts = new Set<string>();
  let phone = opts.phone;
  let phoneServer: https.Server | undefined;
  let phoneHost = '';
  const attached = new WeakSet<Terminal>();
  const approvals = opts.approvals ?? new Approvals();
  const rules = opts.rules ?? (() => DEFAULT_RULES);
  /** Pages currently open. */
  let watchers = 0;
  /** One-time links, by code, with when they stop working. */
  const windowCodes = new Map<string, number>();
  const windowLink = () => {
    const code = crypto.randomBytes(24).toString('hex');
    windowCodes.set(code, Date.now() + 60_000);
    return new URL(`/open/${code}`, `http://${host}:${port}/`).href;
  };

  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  if (terminals && opts.company) {
    const chart = opts.company;
    // Taken over if need be: you asked for this agent to have the role, and it was empty then.
    terminals.onHired = (agentId, { title, charter }) => void chart.takeRole(agentId, title, charter, { takeOver: true });
  }

  const handler = (fromPhone: boolean) => async (req: http.IncomingMessage, res: http.ServerResponse) => {
    try {
      // Host check stops DNS-rebinding pages from reaching us under another name.
      const host = req.headers.host;
      const phoneHostOk = (h: string) => h === phoneHost || PHONE_APP_HOST.test(h);
      if (!host || !(fromPhone ? phoneHostOk(host) : allowedHosts.has(host))) return send(res, 421, { error: 'bad host' });
      const origin = req.headers.origin;
      if (origin) {
        const ours = fromPhone
          ? origin.startsWith('https://') && phoneHostOk(origin.slice(8))
          : allowedHosts.has(origin.replace(/^http:\/\//, ''));
        if (!ours) return send(res, 403, { error: 'bad origin' });
      }
      if (req.method !== 'GET' && req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });

      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);

      if (url.pathname === '/favicon.ico') {
        res.writeHead(204, SECURITY_HEADERS);
        return res.end();
      }

      const asset = STATIC_FILES[url.pathname];
      if (asset) {
        const body = await fs.readFile(new URL(asset.file, WEB_DIR));
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': asset.type });
        return res.end(body);
      }

      // A browser's command line can be read by other programs, so the window is opened at a link
      // that works once and only then hands over the page's token.
      const once = url.pathname.match(/^\/open\/([0-9a-f]{48})$/);
      if (once && !fromPhone && req.method === 'GET') {
        const until = windowCodes.get(once[1]!);
        windowCodes.delete(once[1]!);
        if (!until || until < Date.now()) {
          res.writeHead(410, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('This link has been used or is too old. Open AgentWatch again from its launcher.');
        }
        res.writeHead(303, { ...SECURITY_HEADERS, Location: `/#token=${token}` });
        return res.end();
      }

      if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' });

      // The hook proves it knows the token by signing, so it has its own check. It is local only.
      if (url.pathname === '/api/hook' && req.method === 'POST' && !fromPhone) return await hook(req, res);
      if (url.pathname === '/api/pair' && req.method === 'POST' && fromPhone) return await pair(req, res);

      // EventSource cannot set headers, so reading may also take the token from the query string.
      const bearer = req.headers.authorization?.replace(/^Bearer /, '');
      const given = bearer ?? (req.method === 'GET' ? url.searchParams.get('token') : undefined);
      // The computer's own tokens do not work from the network, and a phone's does not work here.
      const device = fromPhone ? phone!.devices.verify(given) : undefined;
      const admin = !fromPhone && tokensMatch(given, adminToken);
      if (fromPhone ? !device : !admin && !tokensMatch(given, token)) {
        return send(res, 401, { error: 'missing or wrong token' });
      }
      if (fromPhone && !(req.method === 'GET' ? PHONE_GET : PHONE_POST).test(url.pathname)) {
        return send(res, 403, { error: 'not available from a phone' });
      }

      // The phone app's push ID, so a push can wake it when an agent needs you.
      if (url.pathname === '/api/push' && req.method === 'POST' && device) {
        const pushToken = String(parseObject(await readText(req, 8192)).token ?? '');
        if (!/^[\w:.-]{20,4096}$/.test(pushToken)) return send(res, 400, { error: 'not a push token' });
        phone!.devices.setPushToken(device, pushToken);
        return send(res, 200, { push: !!opts.pushRelay });
      }

      if (req.method === 'POST') return await act(req, res, url.pathname, admin, fromPhone);

      if (url.pathname === '/api/phone') {
        // Pairing and removing devices is for the person at the page, not for the token on disk.
        if (admin) return send(res, 403, { error: 'open the AgentWatch page' });
        return send(
          res,
          200,
          phone
            ? { url: `https://${phoneHost}/`, fingerprint: phone.certificate.fingerprint, devices: phone.devices.list(), tunnel: phone.tunnel?.state() }
            : { canEnable: !!opts.phoneControl },
        );
      }

      if (url.pathname === '/api/terminals') return send(res, 200, (terminals?.list() ?? []).map(describe));
      const output = url.pathname.match(/^\/api\/terminals\/([0-9a-f]+)\/stream$/);
      if (output) {
        const terminal = terminals?.get(output[1]!);
        if (!terminal) return send(res, 404, { error: 'no such terminal' });
        return follow(req, res, terminal);
      }

      if (url.pathname === '/api/agents') return send(res, 200, store.list());

      // For the "New agent" dialog. Phones cannot start agents.
      if (url.pathname === '/api/local' && !fromPhone) {
        try {
          return send(res, 200, { models: (await opts.local?.models()) ?? [] });
        } catch (err) {
          if (err instanceof RunnerError) return send(res, 200, { models: [], error: err.message });
          throw err;
        }
      }
      if (url.pathname === '/api/company') return send(res, 200, opts.company?.snapshot() ?? { roles: [], reportsTo: {} });

      // For the desktop app's tray and the phone app's notifications: how many agents need you right now.
      if (url.pathname === '/api/attention') {
        return send(res, 200, attention(store, approvals));
      }

      // For picking where a new agent starts. Phones cannot start agents, so they never see this.
      if (url.pathname === '/api/folders') {
        if (fromPhone) return send(res, 403, { error: 'not from a phone' });
        try {
          return send(res, 200, await listFolders(url.searchParams.get('path'), url.searchParams.get('hidden') === '1'));
        } catch (err) {
          return send(res, 400, { error: `cannot open that folder (${(err as NodeJS.ErrnoException).code ?? 'error'})` });
        }
      }

      // Slash commands for completing in the message box. A phone cannot send them, so it never asks.
      const commandsMatch = url.pathname.match(/^\/api\/agents\/([^/]+)\/commands$/);
      if (commandsMatch) {
        if (fromPhone) return send(res, 403, { error: 'not from a phone' });
        const agent = store.get(decodeURIComponent(commandsMatch[1]!));
        if (!agent) return send(res, 404, { error: 'no such agent' });
        return send(res, 200, await listCommands(agent.source, agent.cwd));
      }

      const eventsMatch = url.pathname.match(/^\/api\/agents\/([^/]+)\/events$/);
      if (eventsMatch) {
        const id = decodeURIComponent(eventsMatch[1]!);
        if (!store.get(id)) return send(res, 404, { error: 'no such agent' });
        return send(res, 200, store.eventsFor(id));
      }

      const planMatch = url.pathname.match(/^\/api\/agents\/([^/]+)\/plan$/);
      if (planMatch) {
        const plan = store.planFor(decodeURIComponent(planMatch[1]!));
        if (!plan) return send(res, 404, { error: 'no plan' });
        // The file is newer than the text in the transcript when it has been edited since.
        let text = plan.text ?? '';
        if (plan.file) text = await fs.readFile(plan.file, 'utf8').catch(() => text);
        return send(res, 200, { text: text.slice(0, MAX_PLAN) });
      }

      if (url.pathname === '/api/memory/export' && !fromPhone) {
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/markdown; charset=utf-8' });
        return res.end(opts.memory?.toMarkdown() ?? '');
      }

      if (url.pathname === '/api/stream') return stream(req, res, device);

      return send(res, 404, { error: 'not found' });
    } catch (err) {
      if (err instanceof HttpError && !res.headersSent) return send(res, err.status, { error: err.message });
      console.error('[server]', err);
      if (!res.headersSent) send(res, 500, { error: 'internal error' });
      else res.end();
    }
  };

  const server = http.createServer(handler(false));

  async function startPhone(options: PhoneOptions) {
    const listener = https.createServer({ key: options.certificate.key, cert: options.certificate.cert }, handler(true));
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(options.port, options.host, resolve);
    });
    phone = options;
    phoneServer = listener;
    phoneHost = `${options.host}:${(listener.address() as AddressInfo).port}`;
  }

  async function stopPhone() {
    const listener = phoneServer;
    phone = undefined;
    phoneServer = undefined;
    phoneHost = '';
    if (!listener) return;
    listener.closeAllConnections();
    await new Promise((resolve) => listener.close(resolve));
  }

  async function pair(req: http.IncomingMessage, res: http.ServerResponse) {
    const body = parseObject(await readText(req, 1024));
    const issued = phone!.devices.redeem(String(body.code ?? ''), String(body.name ?? ''));
    if (!issued) return send(res, 401, { error: 'that code is wrong, used or too old: make a new one' });
    return send(res, 201, { token: issued });
  }

  const describe = (t: Terminal) => ({
    id: t.id,
    command: t.options.command,
    cwd: t.options.cwd,
    agentId: t.agentId,
    exitCode: t.exitCode,
  });

  async function readText(req: http.IncomingMessage, limit: number): Promise<string> {
    if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'send JSON');
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > limit) throw new HttpError(413, 'request too large');
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  function parseObject(text: string): Record<string, unknown> {
    try {
      const body = JSON.parse(text || '{}');
      if (body && typeof body === 'object') return body;
    } catch {
      // Fall through.
    }
    throw new HttpError(400, 'not valid JSON');
  }

  async function hook(req: http.IncomingMessage, res: http.ServerResponse) {
    const text = await readText(req, MAX_HOOK_BODY);
    const nonce = String(req.headers['x-aw-nonce'] ?? '');
    if (!signatureMatches(req.headers['x-aw-signature'], sign(adminToken, 'request', nonce, text))) {
      return send(res, 401, { error: 'bad signature' });
    }
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const context = { approvals, rules, watching: () => watchers > 0, bus: opts.bus, company: opts.company, staysOpen: opts.staysOpen };
    const answer = await handleHook(parseObject(text), context, gone.signal);
    if (res.destroyed) return;
    const reply = answer ? JSON.stringify(answer) : '';
    res.writeHead(200, { ...SECURITY_HEADERS, 'x-aw-signature': sign(adminToken, 'reply', nonce, reply) });
    res.end(reply);
  }

  async function act(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    admin: boolean,
    fromPhone: boolean,
  ) {
    const body = parseObject(await readText(req, MAX_BODY));

    // `aw app` asks for a window. The link is never returned, so the token on disk cannot become the page's.
    if (pathname === '/api/window') {
      if (!admin) return send(res, 403, { error: 'only the aw command opens windows' });
      if (!opts.openWindow) return send(res, 409, { error: 'this AgentWatch cannot open windows' });
      opts.openWindow(windowLink());
      return send(res, 200, {});
    }

    if (pathname === '/api/phone/enable' || pathname === '/api/phone/disable') {
      if (admin) return send(res, 403, { error: 'open the AgentWatch page' });
      const control = opts.phoneControl;
      if (!control) return send(res, 409, { error: 'phone access is set when AgentWatch starts: use aw start --phone' });
      if (pathname === '/api/phone/disable') {
        await stopPhone();
        await control.disable();
      } else if (!phone) {
        try {
          const team = typeof body.team === 'string' && body.team.length <= 200 ? body.team : undefined;
          await startPhone(await control.enable(team));
        } catch (err) {
          await control.disable().catch(() => undefined);
          return send(res, 409, { error: `phone access could not start: ${(err as Error).message}` });
        }
      }
      return send(res, 200, {});
    }

    if (pathname === '/api/phone/pair' || pathname === '/api/phone/revoke') {
      if (admin) return send(res, 403, { error: 'open the AgentWatch page' });
      if (!phone) return send(res, 409, { error: 'phone access is off. Start AgentWatch with: aw start --phone' });
      if (pathname === '/api/phone/revoke') {
        if (!phone.devices.revoke(String(body.id))) return send(res, 404, { error: 'no such device' });
        return send(res, 200, {});
      }
      const { code, expiresAt } = phone.devices.startPairing();
      // The fingerprint lets the phone app trust exactly this certificate; the page ignores it.
      // The room lets the app reach this computer through the relay when not on the same network.
      const away = phone.tunnel ? `&room=${phone.tunnel.room}&relay=${encodeURIComponent(phone.tunnel.relay)}` : '';
      const link = `https://${phoneHost}/#pair=${code}&fp=${encodeURIComponent(phone.certificate.fingerprint)}${away}`;
      const qr = qrcode(0, 'M');
      qr.addData(link);
      qr.make();
      const size = qr.getModuleCount();
      const rows = Array.from({ length: size }, (_, r) =>
        Array.from({ length: size }, (_, c) => (qr.isDark(r, c) ? '1' : '0')).join(''),
      );
      return send(res, 200, { link, expiresAt, rows });
    }

    if (pathname.startsWith('/api/company/')) return company(res, pathname, body, admin);
    if (pathname.startsWith('/api/memory/')) return await remember(res, pathname, body, admin);

    const answered = pathname.match(/^\/api\/approvals\/([0-9a-f]+)$/);
    if (answered) {
      // Only the page's token: the token on disk is readable by the very agents being approved.
      if (admin) return send(res, 403, { error: 'answer from the AgentWatch page' });
      const { decision } = body;
      if (decision !== 'allow' && decision !== 'deny') return send(res, 400, { error: 'decision must be allow or deny' });
      if (!approvals.decide(answered[1]!, decision)) return send(res, 409, { error: 'that request is no longer open' });
      return send(res, 200, {});
    }

    if (pathname === '/api/tasks') {
      // The merge gate is yours, so like approvals this is not for the token on disk.
      if (admin) return send(res, 403, { error: 'change stages from the AgentWatch page' });
      const { key, stage } = body;
      if (typeof key !== 'string' || !STAGES.includes(stage as Stage)) {
        return send(res, 400, { error: 'key and a known stage are required' });
      }
      if (!opts.tasks?.setStage(key, stage as Stage)) return send(res, 404, { error: 'no such task' });
      return send(res, 200, {});
    }

    const naming = pathname.match(/^\/api\/agents\/([^/]+)\/name$/);
    if (naming) {
      const id = decodeURIComponent(naming[1]!);
      if (!store.get(id)) return send(res, 404, { error: 'no such agent' });
      if (typeof body.name !== 'string') return send(res, 400, { error: 'name must be text' });
      if (opts.remembered) opts.remembered.setName(id, body.name);
      else store.setName(id, body.name);
      return send(res, 200, { name: store.get(id)?.name ?? '' });
    }

    // Removing stops it if it can, then hides it and its subagents from the page.
    // The tool's own files are left alone: AgentWatch only reads them.
    const removing = pathname.match(/^\/api\/agents\/([^/]+)\/remove$/);
    if (removing) {
      const agent = store.get(decodeURIComponent(removing[1]!));
      if (!agent) return send(res, 404, { error: 'no such agent' });
      const terminal = agent.terminalId ? terminals?.get(agent.terminalId) : undefined;
      const live = terminal && !terminal.exited ? terminal : undefined;
      if (opts.local?.has(agent.id)) opts.local.stop(agent.id);
      else if (live) live.stop();
      else if (agent.status !== 'finished' && agent.pid) opts.stopExternal?.(agent);
      const removed = opts.remembered ? opts.remembered.remove(agent.id) : store.dismissWithChildren(agent.id);
      return send(res, 200, { removed });
    }

    // "Ask…": have this agent ask a colleague something.
    const asking = pathname.match(/^\/api\/agents\/([^/]+)\/ask$/);
    if (asking) {
      // It speaks as you, so never with the token agents can read.
      if (admin) return send(res, 403, { error: 'ask from the AgentWatch page' });
      if (!opts.bus) return send(res, 404, { error: 'not found' });
      const agent = store.get(decodeURIComponent(asking[1]!));
      if (!agent) return send(res, 404, { error: 'no such agent' });
      if (body.cancel === true) {
        opts.bus.dropErrand(agent.id);
        return send(res, 200, {});
      }
      const question = typeof body.question === 'string' ? cleanMessage(body.question) : '';
      if (typeof body.to !== 'string' || !question) return send(res, 400, { error: 'say who to ask and what' });
      if (question.length > MAX_QUESTION) return send(res, 400, { error: `keep the question under ${MAX_QUESTION} characters` });
      if (isSubagent(agent)) return send(res, 409, { error: 'subagents answer only to the agent that started them' });
      try {
        opts.bus.askThrough(agent.id, body.to, question);
      } catch (err) {
        if (err instanceof ChartError) return send(res, 409, { error: err.message });
        throw err;
      }
      const waiting = opts.bus.snapshot().errands.some((e) => e.agent === agent.id);
      return send(res, 200, { waiting });
    }

    // Moving a session that was started elsewhere into a terminal AgentWatch owns, so it can be messaged.
    const continuing = pathname.match(/^\/api\/agents\/([^/]+)\/continue$/);
    if (continuing) {
      if (fromPhone) return send(res, 403, { error: 'start agents on the computer' });
      if (!terminals) return send(res, 409, { error: 'this AgentWatch cannot start agents' });
      const agent = store.get(decodeURIComponent(continuing[1]!));
      if (!agent) return send(res, 404, { error: 'no such agent' });
      const how = resumeCommand(agent);
      if (!how) return send(res, 409, { error: 'only Claude Code and Codex conversations can be continued here' });
      if (agent.terminalId && !agent.terminalExited) return send(res, 409, { error: 'it already runs in AgentWatch' });
      if (agent.status === 'running') return send(res, 409, { error: 'it is working right now: wait until it finishes its turn' });
      if (!agent.cwd) return send(res, 409, { error: 'its folder is not known' });
      // The old window must let go first, or two programs would write the same conversation.
      if (agent.source === 'claude' && agent.status !== 'finished') {
        const closed = !!agent.pid && !!opts.stopExternal?.(agent);
        if (closed) await processGone(agent.pid!);
        // VS Code can keep a conversation open without a process of its own we can find.
        else if (body.closed !== true) {
          return send(res, 409, { error: 'close it where it is open (for example its VS Code panel) first, then continue', stillOpen: true });
        }
      }
      try {
        const company = !!opts.company?.roleOf(agent.id);
        const terminal = terminals.start({ ...how, cwd: agent.cwd, agentId: agent.id, company, cols: 100, rows: 30 });
        return send(res, 201, describe(terminal));
      } catch (err) {
        return send(res, 400, { error: `could not continue it: ${(err as Error).message}` });
      }
    }

    if (pathname === '/api/local') return startLocal(res, body, admin);
    const local = pathname.match(/^\/api\/agents\/([^/]+)\/(message|interrupt|stop)$/);
    if (local && opts.local?.has(decodeURIComponent(local[1]!))) {
      // What is said here counts as your word, so never with the token agents can read.
      if (admin) return send(res, 403, { error: 'talk to it from the AgentWatch page' });
      const id = decodeURIComponent(local[1]!);
      if (local[2] === 'stop') opts.local.stop(id);
      else if (local[2] === 'interrupt') opts.local.interrupt(id);
      else {
        const message = typeof body.text === 'string' ? cleanMessage(body.text) : '';
        if (!message) return send(res, 400, { error: 'say something' });
        try {
          opts.local.send(id, message);
        } catch (err) {
          if (err instanceof RunnerError) return send(res, 409, { error: err.message });
          throw err;
        }
      }
      return send(res, 200, {});
    }

    if (!terminals) return send(res, 404, { error: 'not found' });
    const text = (key: string) => (typeof body[key] === 'string' ? (body[key] as string) : undefined);
    const size = (key: string) => (Number.isFinite(body[key]) ? (body[key] as number) : undefined);

    if (pathname === '/api/terminals') {
      const command = text('command');
      const cwd = text('cwd');
      const args = body.args ?? [];
      if (!command || !cwd) return send(res, 400, { error: 'command and cwd are required' });
      if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) {
        return send(res, 400, { error: 'args must be a list of text' });
      }
      if (!admin && (!PRESETS.includes(command) || args.length)) {
        return send(res, 403, { error: `the page can only start: ${PRESETS.join(', ')}` });
      }
      let position: Position | undefined;
      if (body.position !== undefined) {
        const { title, charter } = (body.position ?? {}) as Record<string, unknown>;
        if (!opts.company) return send(res, 409, { error: 'this AgentWatch has no company' });
        // Like any change to the chart: only from the page, never with the token agents can read.
        if (admin) return send(res, 403, { error: 'hire from the AgentWatch page' });
        if (typeof title !== 'string' || !cleanTitle(title)) return send(res, 400, { error: 'a role needs a title' });
        if (!PRESETS.includes(command) || args.length) return send(res, 400, { error: `only ${PRESETS.join(' and ')} can be hired` });
        const role = opts.company.roleByTitle(title);
        if (role && opts.company.heldNow(role)) {
          return send(res, 409, { error: `${role.title} is held by an agent that is still working` });
        }
        position = { title: cleanTitle(title), ...(typeof charter === 'string' && charter.trim() && { charter }) };
      }
      try {
        const terminal = terminals.start({
          command,
          args: position ? [HIRE_PROMPT] : args,
          position,
          cwd,
          cols: size('cols'),
          rows: size('rows'),
          role: text('role'),
          parentId: text('parent'),
          area: text('area'),
        });
        return send(res, 201, describe(terminal));
      } catch (err) {
        return send(res, 400, { error: `could not start ${command}: ${(err as Error).message}` });
      }
    }

    const onTerminal = pathname.match(/^\/api\/terminals\/([0-9a-f]+)\/(input|resize)$/);
    if (onTerminal) {
      const terminal = terminals.get(onTerminal[1]!);
      if (!terminal) return send(res, 404, { error: 'no such terminal' });
      if (onTerminal[2] === 'input') {
        terminal.lastTyped = Date.now();
        terminal.write(text('data') ?? '');
      } else terminal.resize(size('cols') ?? 100, size('rows') ?? 30);
      return send(res, 200, {});
    }

    const onAgent = pathname.match(/^\/api\/agents\/([^/]+)\/(message|interrupt|stop)$/);
    if (!onAgent) return send(res, 404, { error: 'not found' });
    const agent = store.get(decodeURIComponent(onAgent[1]!));
    if (!agent) return send(res, 404, { error: 'no such agent' });
    const terminal = agent.terminalId ? terminals.get(agent.terminalId) : undefined;
    const live = terminal && !terminal.exited ? terminal : undefined;


    if (onAgent[2] === 'stop') {
      if (live) live.stop();
      else if (!opts.stopExternal?.(agent)) return send(res, 409, { error: 'this agent cannot be stopped from here' });
      return send(res, 200, {});
    }

    if (!live) return send(res, 409, { error: 'AgentWatch does not own a terminal for this agent' });
    if (onAgent[2] === 'interrupt') {
      live.interrupt();
      return send(res, 200, {});
    }
    // In Claude Code and Codex these start a shell command or change settings, past every approval.
    if (fromPhone && /^[!/]/.test(cleanMessage(text('text') ?? ''))) {
      return send(res, 403, { error: 'commands starting with ! or / can only be typed on the computer' });
    }
    // Typing into a question would answer it, possibly approving something by accident.
    if (agent.blocked || live.prompt || approvals.has(agent.id)) return send(res, 409, { error: 'it is asking a question: answer it in the terminal' });
    if (agent.id.startsWith('term:') && (agent.source === 'claude' || agent.source === 'codex')) {
      return send(res, 409, { error: 'no session yet: type in the terminal first' });
    }
    await live.send(text('text') ?? '');
    return send(res, 200, {});
  }

  /**
   * The company. Agents reach it through `aw mcp`, which holds the token on disk; changing the
   * chart from the page needs the page's token, like approvals do.
   */
  async function company(res: http.ServerResponse, pathname: string, body: Record<string, unknown>, admin: boolean) {
    const chart = opts.company;
    if (!chart) return send(res, 404, { error: 'not found' });
    const text = (key: string) => (typeof body[key] === 'string' ? (body[key] as string) : undefined);

    // As `aw mcp` starts, so a new agent knows the essentials of where it is.
    if (pathname === '/api/company/briefing') {
      if (!admin) return send(res, 403, { error: 'only for agents, through aw mcp' });
      const cwd = text('cwd');
      return send(res, 200, { text: opts.memory && cwd ? startNotes(opts.memory, repoRoot(cwd) ?? cwd) : '' });
    }

    if (pathname === '/api/company/call') {
      if (!admin) return send(res, 403, { error: 'only for agents, through aw mcp' });
      const name = text('name');
      const pid = body.pid;
      if (!name || !Number.isInteger(pid)) return send(res, 400, { error: 'name and pid are required' });
      const args = body.arguments && typeof body.arguments === 'object' ? (body.arguments as Record<string, unknown>) : {};
      const thread = text('thread');
      const call = { name, args };
      let caller = await opts.identify?.(pid as number, thread, call);
      // A new session's first call can arrive before its tool has written the file we read.
      for (let waited = 0; !caller && waited < IDENTIFY_WAIT_MS && !res.destroyed; waited += IDENTIFY_EVERY_MS) {
        await new Promise((resolve) => setTimeout(resolve, IDENTIFY_EVERY_MS));
        caller = await opts.identify?.(pid as number, thread, call);
      }
      const gone = new AbortController();
      res.on('close', () => gone.abort());
      const context = { store, company: chart, bus: opts.bus, memory: opts.memory, approvals, hiring: opts.hiring };
      const answer = await companyCall(name, args, caller, context, gone.signal);
      if (res.destroyed) return;
      return send(res, 200, answer);
    }

    if (admin) return send(res, 403, { error: 'change the chart from the AgentWatch page' });
    try {
      if (pathname === '/api/company/pause') {
        if (!opts.bus) return send(res, 404, { error: 'not found' });
        if (typeof body.paused !== 'boolean') return send(res, 400, { error: 'paused must be true or false' });
        opts.bus.setPaused(body.paused);
        return send(res, 200, {});
      }
      if (pathname === '/api/company/manager') {
        const node = text('node');
        const manager = body.manager === null ? undefined : text('manager');
        if (!node || (manager === undefined && body.manager !== null)) return send(res, 400, { error: 'node and manager are required' });
        chart.setManager(node, manager);
        return send(res, 200, {});
      }
      if (pathname === '/api/company/role') {
        const agent = text('agent');
        const title = text('title');
        if (!agent || title === undefined) return send(res, 400, { error: 'agent and title are required' });
        if (!title.trim()) chart.leaveRole(agent);
        // You are the one asking, so a role another agent holds is handed over.
        else chart.takeRole(agent, title, text('charter'), { takeOver: true });
        return send(res, 200, {});
      }
      const waking = pathname.match(/^\/api\/company\/roles\/([^/]+)\/resume$/);
      if (waking) {
        if (typeof body.on !== 'boolean') return send(res, 400, { error: 'on must be true or false' });
        if (!chart.setAutoResume(decodeURIComponent(waking[1]!), body.on)) return send(res, 404, { error: 'no such role' });
        return send(res, 200, {});
      }
      const hiring = pathname.match(/^\/api\/company\/roles\/([^/]+)\/hiring$/);
      if (hiring) {
        if (typeof body.on !== 'boolean') return send(res, 400, { error: 'on must be true or false' });
        if (!chart.setMayHire(decodeURIComponent(hiring[1]!), body.on)) return send(res, 409, { error: 'nobody holds that role' });
        return send(res, 200, {});
      }
      const deleting = pathname.match(/^\/api\/company\/roles\/([^/]+)\/delete$/);
      if (deleting) {
        if (!chart.deleteRole(decodeURIComponent(deleting[1]!))) return send(res, 404, { error: 'no such role' });
        return send(res, 200, {});
      }
    } catch (err) {
      if (err instanceof ChartError) return send(res, 409, { error: err.message });
      throw err;
    }
    return send(res, 404, { error: 'not found' });
  }

  /** Your own changes to shared memory. Agents write it through their tools, never here. */
  async function remember(res: http.ServerResponse, pathname: string, body: Record<string, unknown>, admin: boolean) {
    const memory = opts.memory;
    if (!memory) return send(res, 404, { error: 'not found' });
    if (admin) return send(res, 403, { error: 'change memory from the AgentWatch page' });
    try {
      // Who writes the work log, if anyone. It sends what agents did to that model.
      if (pathname === '/api/memory/digests') {
        const by = body.by;
        if (!opts.digests) return send(res, 404, { error: 'not found' });
        const models = typeof by === 'string' && by.startsWith('ollama:') ? await opts.local?.models().catch(() => []) : [];
        if (by !== '' && by !== 'claude' && !models?.some((m) => by === `ollama:${m}`)) return send(res, 400, { error: 'not a model that can be used' });
        opts.digests.setBy(by as string);
        return send(res, 200, {});
      }
      if (pathname === '/api/memory/log/clear') {
        memory.clearLog();
        return send(res, 200, {});
      }
      const logged = pathname.match(/^\/api\/memory\/log\/(w[0-9a-f]+)\/delete$/);
      if (logged) return memory.removeLog(logged[1]!) ? send(res, 200, {}) : send(res, 404, { error: 'no such entry' });
      if (pathname === '/api/memory/add') {
        const { text, project } = body;
        if (typeof text !== 'string') return send(res, 400, { error: 'text is required' });
        const scoped = typeof project === 'string' && project !== '';
        const entry = memory.add({ text, scope: scoped ? 'project' : 'company', ...(scoped && { project }), author: 'You' });
        return send(res, 201, { id: entry.id });
      }
      const on = pathname.match(/^\/api\/memory\/(m[0-9a-f]+)\/(edit|delete)$/);
      if (!on) return send(res, 404, { error: 'not found' });
      const done =
        on[2] === 'delete'
          ? memory.remove(on[1]!)
          : memory.edit(on[1]!, {
              ...(typeof body.text === 'string' && { text: body.text }),
              ...(typeof body.pinned === 'boolean' && { pinned: body.pinned }),
            });
      return done ? send(res, 200, {}) : send(res, 404, { error: 'no such entry' });
    } catch (err) {
      if (err instanceof MemoryError) return send(res, 409, { error: err.message });
      throw err;
    }
  }

  /** A new agent on a local model, in a folder, and in a role if you gave one. */
  async function startLocal(res: http.ServerResponse, body: Record<string, unknown>, admin: boolean) {
    if (admin) return send(res, 403, { error: 'start it from the AgentWatch page' });
    if (!opts.local) return send(res, 404, { error: 'not found' });
    const { model, cwd } = body;
    if (typeof model !== 'string' || !model || typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
      return send(res, 400, { error: 'model and a full folder path are required' });
    }
    const { title, charter } = (body.position ?? {}) as Record<string, unknown>;
    if (body.position !== undefined) {
      if (!opts.company) return send(res, 409, { error: 'this AgentWatch has no company' });
      if (typeof title !== 'string' || !cleanTitle(title)) return send(res, 400, { error: 'a role needs a title' });
      const role = opts.company.roleByTitle(title);
      if (role && opts.company.heldNow(role)) return send(res, 409, { error: `${role.title} is held by an agent that is still working` });
    }
    try {
      if (!(await opts.local.models()).includes(model)) return send(res, 409, { error: 'that model is not installed, or cannot use tools' });
      const agentId = opts.local.start(model, cwd);
      if (typeof title === 'string') opts.company!.takeRole(agentId, title, typeof charter === 'string' ? charter : undefined, { takeOver: true });
      return send(res, 201, { agentId });
    } catch (err) {
      if (err instanceof RunnerError || err instanceof ChartError) return send(res, 409, { error: err.message });
      throw err;
    }
  }

  /** Replay what the terminal has shown, then follow it. */
  function follow(req: http.IncomingMessage, res: http.ServerResponse, terminal: Terminal) {
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
    const write = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    const others = terminal.listenerCount('data');
    // If someone was attached before, the program's questions to the terminal were answered then.
    write('replay', { data: terminal.buffer, answered: attached.has(terminal), shared: others > 0 });
    attached.add(terminal);

    if (terminal.exited) write('exit', { code: terminal.exitCode });
    const onData = (data: string) => write('data', data);
    const onExit = (code: number) => write('exit', { code });
    terminal.on('data', onData);
    terminal.on('exit', onExit);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(ping);
      terminal.off('data', onData);
      terminal.off('exit', onExit);
    });
  }

  function stream(req: http.IncomingMessage, res: http.ServerResponse, device?: string) {
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/event-stream',
      Connection: 'keep-alive',
    });
    const write = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    // A removed phone is cut off at once, not at its next request.
    const onRevoked = (id: string) => void (id === device && res.destroy());
    if (device) phone!.devices.on('revoked', onRevoked);
    write('me', { phone: !!device });
    write('snapshot', store.list());
    write('approvals', approvals.list());
    write('models', store.models);
    const onThreads = () => write('threads', opts.bus!.snapshot());
    if (opts.bus) {
      onThreads();
      opts.bus.on('change', onThreads);
    }
    const onMemory = () => write('memory', opts.memory!.list());
    if (opts.memory) {
      onMemory();
      opts.memory.on('change', onMemory);
    }
    const onLog = () => write('worklog', { by: opts.digests?.by ?? '', problem: opts.digests?.problem, entries: opts.memory!.workLog() });
    let offDigests: (() => void) | undefined;
    if (opts.memory) {
      onLog();
      opts.memory.on('change', onLog);
      offDigests = opts.digests?.onChange(onLog);
    }
    const onCompany = () => write('company', opts.company!.snapshot());
    if (opts.company) {
      onCompany();
      opts.company.on('change', onCompany);
    }
    const onModels = (m: string[]) => write('models', m);
    const onTasks = () => write('tasks', { tasks: opts.tasks?.list() ?? [], week: opts.tasks?.week() });
    onTasks();
    opts.tasks?.on('change', onTasks);
    store.on('models', onModels);
    watchers++;
    const onApprovals = () => write('approvals', approvals.list());
    approvals.on('change', onApprovals);

    const onAgent = (a: unknown) => write('agent', a);
    const onRemoved = (id: string) => write('removed', { id });
    const onEvent = (e: unknown) => write('event', e);
    store.on('agent', onAgent);
    store.on('removed', onRemoved);
    store.on('event', onEvent);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);

    req.on('close', () => {
      clearInterval(ping);
      phone?.devices.off('revoked', onRevoked);
      store.off('agent', onAgent);
      store.off('removed', onRemoved);
      store.off('event', onEvent);
      store.off('models', onModels);
      opts.company?.off('change', onCompany);
      opts.bus?.off('change', onThreads);
      opts.memory?.off('change', onMemory);
      opts.memory?.off('change', onLog);
      offDigests?.();
      opts.tasks?.off('change', onTasks);
      approvals.off('change', onApprovals);
      // With no page open, hand Claude's questions back to Claude.
      if (--watchers === 0) approvals.withdrawWhere((a) => !a.terminalId && !a.company && !a.waits);
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 7317, host, resolve);
  });
  const { port } = server.address() as AddressInfo;
  allowedHosts = new Set([`${host}:${port}`, `localhost:${port}`]);

  if (opts.phone) {
    try {
      await startPhone(opts.phone);
    } catch (err) {
      // Left on from last time, but the port is taken now: run without it rather than not at all.
      if (!opts.phoneControl) throw err;
      console.error(`Phone access is on but could not listen: ${(err as Error).message}`);
      opts.phoneControl.suspend();
    }
  }

  return {
    url: `http://${host}:${port}/`,
    token,
    adminToken,
    get phoneUrl() {
      return phone && `https://${phoneHost}/`;
    },
    windowLink,
    close: async () => {
      await stopPhone();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
