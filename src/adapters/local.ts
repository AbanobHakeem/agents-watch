// Local models. A model server only sees requests, not agents, so agents talk to this proxy
// instead of the model; it forwards everything unchanged and notes what was said.

import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import type { Store } from '../core/store.ts';
import { emptyTokens, type Status, type TokenTotals } from '../core/types.ts';
import type { ParsedEvent } from './claude-parse.ts';
import { newMessages, parseChatRequest, Reply, textOf, type ChatRequest } from './local-parse.ts';
import { oneLine } from './text.ts';

const CHAT_PATHS = new Set(['/v1/chat/completions', '/api/chat']);
const MAX_BODY = 32 * 1024 * 1024;
const WAITING_WINDOW_MS = 10 * 60_000;
const FORGET_MS = 24 * 60 * 60_000;
const MAX_CONVERSATIONS = 100;
const POLL_MS = 5_000;

interface Conversation {
  id: string;
  title?: string;
  model: string;
  seen: number;
  inFlight: number;
  /** The last answer asked for a tool, so the agent is busy running it. */
  usingTool: boolean;
  tokens: TokenTotals;
  contextTokens?: number;
  startedAt: string;
  lastEventAt: string;
  lastAction?: string;
}

export function localStatus(c: { inFlight: number; usingTool: boolean; lastEventAt: string }, now = Date.now()): Status {
  if (c.inFlight > 0) return 'running';
  if (now - Date.parse(c.lastEventAt) > WAITING_WINDOW_MS) return 'idle';
  return c.usingTool ? 'running' : 'waiting';
}

export class LocalProxy {
  private store: Store;
  private upstream: URL;
  private server?: http.Server;
  private timer?: NodeJS.Timeout;
  private conversations = new Map<string, Conversation>();
  private hosts = new Set<string>();

  constructor(store: Store, upstream: string) {
    this.store = store;
    this.upstream = new URL(upstream);
  }

  /** Returns the address agents should use. */
  async start(port: number): Promise<string> {
    const server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    this.server = server;
    const actual = (server.address() as AddressInfo).port;
    this.hosts = new Set([`127.0.0.1:${actual}`, `localhost:${actual}`]);
    this.timer = setInterval(() => void this.tick(), POLL_MS);
    void this.tick();
    return `http://127.0.0.1:${actual}`;
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      // Web pages must not be able to use your model through this port.
      const origin = req.headers.origin;
      if (!this.hosts.has(req.headers.host ?? '') || (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin))) {
        res.writeHead(403).end('refused');
        return;
      }
      const record = req.method === 'POST' && CHAT_PATHS.has((req.url ?? '').split('?')[0]!);
      if (!record) return this.forward(req, res);

      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY) {
          res.writeHead(413).end('request too large');
          return;
        }
        chunks.push(chunk as Buffer);
      }
      const body = Buffer.concat(chunks);
      const request = parseChatRequest(body.toString('utf8'));
      if (!request) return this.forward(req, res, body);
      this.forward(req, res, body, this.begin(request, req.headers['x-agentwatch-agent']));
    } catch (err) {
      console.error('[local]', (err as Error).message);
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  }

  private forward(req: http.IncomingMessage, res: http.ServerResponse, body?: Buffer, record?: Conversation): void {
    const headers: http.OutgoingHttpHeaders = { ...req.headers, host: this.upstream.host };
    delete headers.origin;
    delete headers['x-agentwatch-agent'];
    delete headers['accept-encoding']; // so the answer can be read on the way through
    if (body) {
      headers['content-length'] = body.length;
      delete headers['transfer-encoding'];
    }
    const reply = new Reply();
    const decoder = new StringDecoder('utf8');
    let status = 0;
    let finished = false;
    const finish = (failure?: string) => {
      if (finished || !record) return;
      finished = true;
      reply.feed(decoder.end());
      this.complete(record, reply, failure);
    };

    // Only the path comes from the caller: the server it goes to is always the configured one.
    const client = this.upstream.protocol === 'https:' ? https : http;
    const base = this.upstream.pathname.replace(/\/$/, '');
    const out = client.request(
      {
        hostname: this.upstream.hostname,
        port: this.upstream.port || undefined,
        method: req.method,
        path: base + req.url,
        headers,
      },
      (answer) => {
        status = answer.statusCode ?? 502;
        res.writeHead(status, answer.headers);
        answer.on('data', (chunk: Buffer) => {
          res.write(chunk);
          if (record) reply.feed(decoder.write(chunk));
        });
        answer.on('end', () => {
          res.end();
          finish(status >= 400 ? `The model server answered ${status}` : undefined);
        });
        answer.on('error', () => res.destroy());
      },
    );
    out.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(`AgentWatch could not reach the model server at ${this.upstream.origin}`);
      finish('Could not reach the model server');
    });
    // The agent gave up (for example you interrupted it): stop the model too.
    res.on('close', () => {
      if (res.writableEnded) return;
      out.destroy();
      finish('Request cancelled');
    });
    if (body) out.end(body);
    else req.pipe(out);
  }

  /** Requests carry no session id, so a conversation is known by how it began. */
  private begin(request: ChatRequest, named: string | string[] | undefined): Conversation {
    const first = (role: string) => textOf(request.messages.find((m) => m.role === role)?.content);
    const key = typeof named === 'string' && named ? named : `${request.model}\n${first('system')}\n${first('user')}`;
    const id = `local:${crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
    const now = new Date().toISOString();
    let c = this.conversations.get(id);
    if (!c) {
      c = {
        id,
        title: typeof named === 'string' && named ? named : oneLine(first('user'), 80) || undefined,
        model: request.model,
        seen: 0,
        inFlight: 0,
        usingTool: false,
        tokens: emptyTokens(),
        startedAt: now,
        lastEventAt: now,
      };
      this.conversations.set(id, c);
      if (this.conversations.size > MAX_CONVERSATIONS) this.forget(this.conversations.keys().next().value!);
    }
    c.model = request.model;
    c.inFlight++;
    this.render(c); // the agent must exist before its events
    this.note(c, newMessages(request, c.seen));
    c.seen = request.messages.length + 1; // plus the answer, which the next request will repeat
    return c;
  }

  private complete(c: Conversation, reply: Reply, failure: string | undefined): void {
    c.inFlight--;
    const events: ParsedEvent[] = reply.end();
    if (failure) events.push({ kind: 'error', summary: failure });
    c.usingTool = events.some((e) => e.kind === 'tool_call');
    c.tokens.input += reply.input;
    c.tokens.output += reply.output;
    if (reply.input) c.contextTokens = reply.input;
    this.note(c, events);
  }

  private note(c: Conversation, events: ParsedEvent[]): void {
    c.lastEventAt = new Date().toISOString();
    for (const e of events) {
      c.lastAction = e.summary;
      this.store.addEvent({ agentId: c.id, time: c.lastEventAt, ...e });
    }
    this.render(c);
  }

  private render(c: Conversation): void {
    if (!this.conversations.has(c.id)) return;
    this.store.upsert({
      id: c.id,
      source: 'local',
      status: localStatus(c),
      repo: 'local models',
      project: 'local models',
      model: c.model,
      title: c.title,
      startedAt: c.startedAt,
      lastEventAt: c.lastEventAt,
      lastAction: c.lastAction,
      tokens: { ...c.tokens },
      contextTokens: c.contextTokens,
    });
  }

  private forget(id: string): void {
    this.conversations.delete(id);
    this.store.remove(id);
  }

  private async tick(): Promise<void> {
    for (const c of this.conversations.values()) {
      if (!c.inFlight && Date.now() - Date.parse(c.lastEventAt) > FORGET_MS) this.forget(c.id);
      else this.render(c);
    }
    this.store.setModels(await this.loadedModels());
  }

  /** Ollama says what is in memory; llama.cpp lists what it serves. Empty when neither answers. */
  async loadedModels(): Promise<string[]> {
    const ask = async (path: string) => {
      const url = this.upstream.href.replace(/\/$/, '') + path;
      const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      return res.ok ? ((await res.json()) as any) : undefined;
    };
    try {
      const ollama = await ask('/api/ps');
      if (Array.isArray(ollama?.models)) return ollama.models.map((m: any) => String(m.name));
      const openai = await ask('/v1/models');
      return Array.isArray(openai?.data) ? openai.data.map((m: any) => String(m.id)) : [];
    } catch {
      return [];
    }
  }
}
