// HTTP service for the UI. Locked down from day one (PLAN.md, "Risks"):
//   - listens on 127.0.0.1 only
//   - every API request needs the random token generated at start
//   - requests from other origins, or with an unexpected Host header (DNS rebinding), are refused

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Store } from './core/store.ts';

const WEB_DIR = new URL('../web/', import.meta.url);
const STATIC_FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/tree.js': { file: 'tree.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'",
  'Cache-Control': 'no-store',
};

export interface ServerOptions {
  store: Store;
  host?: string;
  port?: number;
  token?: string;
}

export interface RunningServer {
  url: string;
  token: string;
  close(): Promise<void>;
}

function tokensMatch(given: string | null | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  const host = opts.host ?? '127.0.0.1';
  const token = opts.token ?? crypto.randomBytes(32).toString('hex');
  const { store } = opts;
  let allowedHosts = new Set<string>();

  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    try {
      // Host check stops DNS-rebinding pages from reaching us under another name.
      if (!req.headers.host || !allowedHosts.has(req.headers.host)) return send(res, 421, { error: 'bad host' });
      const origin = req.headers.origin;
      if (origin && !allowedHosts.has(origin.replace(/^http:\/\//, ''))) {
        return send(res, 403, { error: 'bad origin' });
      }
      if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' });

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

      if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' });

      // EventSource cannot set headers, so the token may also come in the query string.
      const bearer = req.headers.authorization?.replace(/^Bearer /, '');
      if (!tokensMatch(bearer ?? url.searchParams.get('token'), token)) {
        return send(res, 401, { error: 'missing or wrong token' });
      }

      if (url.pathname === '/api/agents') return send(res, 200, store.list());

      const eventsMatch = url.pathname.match(/^\/api\/agents\/([^/]+)\/events$/);
      if (eventsMatch) {
        const id = decodeURIComponent(eventsMatch[1]!);
        if (!store.get(id)) return send(res, 404, { error: 'no such agent' });
        return send(res, 200, store.eventsFor(id));
      }

      if (url.pathname === '/api/stream') return stream(req, res);

      return send(res, 404, { error: 'not found' });
    } catch (err) {
      console.error('[server]', err);
      if (!res.headersSent) send(res, 500, { error: 'internal error' });
      else res.end();
    }
  });

  function stream(req: http.IncomingMessage, res: http.ServerResponse) {
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/event-stream',
      Connection: 'keep-alive',
    });
    const write = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    write('snapshot', store.list());

    const onAgent = (a: unknown) => write('agent', a);
    const onRemoved = (id: string) => write('removed', { id });
    const onEvent = (e: unknown) => write('event', e);
    store.on('agent', onAgent);
    store.on('removed', onRemoved);
    store.on('event', onEvent);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);

    req.on('close', () => {
      clearInterval(ping);
      store.off('agent', onAgent);
      store.off('removed', onRemoved);
      store.off('event', onEvent);
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 7317, host, resolve);
  });
  const { port } = server.address() as AddressInfo;
  allowedHosts = new Set([`${host}:${port}`, `localhost:${port}`]);

  return {
    url: `http://${host}:${port}/`,
    token,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
