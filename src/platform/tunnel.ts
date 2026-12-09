// The computer's end of the tunnel through the relay, so a paired phone can reach this computer
// from anywhere without opening a port. It keeps one WebSocket open to the relay and, for each
// stream a phone opens, a local connection to the phone listener. What passes is the phone's TLS
// connection to that listener: the relay sees only encrypted bytes. See relay/src/tunnel.ts.

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export const OPEN = 1;
export const DATA = 2;
export const END = 3;
export const GONE = 4;

const MAX_CHUNK = 64 * 1024;
const PING_MS = 30_000;
/** Without a word from the relay for this long, the connection is taken to be dead. */
const SILENT_MS = 75_000;
const MAX_BACKOFF_MS = 60_000;

/** This computer's tunnel secret: made once, readable only by you. */
export function tunnelKey(dataDir: string): string {
  const file = path.join(dataDir, 'tunnel.json');
  try {
    const { key } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof key === 'string' && /^[0-9a-f]{64}$/.test(key)) return key;
  } catch {
    // Not made yet.
  }
  const key = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ key }) + '\n', { mode: 0o600 });
  return key;
}

/** The room's name, which phones learn from the pairing code. The relay checks it against the key. */
export function roomFor(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
}

/** The relay's address for tunnels, from the push relay's: https://relay.example/ → wss://relay.example */
export function tunnelBase(relay: string): string {
  const url = new URL(relay);
  return `${url.protocol === 'http:' ? 'ws:' : 'wss:'}//${url.host}`;
}

/** `refused`: the relay did not accept the team code. */
export type TunnelState = 'connecting' | 'connected' | 'offline' | 'refused';

interface WebSocketLike {
  binaryType: string;
  readyState: number;
  send(data: Uint8Array | string): void;
  close(): void;
  addEventListener(type: string, listener: (event: any) => void): void;
}

type MakeSocket = (url: string) => WebSocketLike;

export interface TunnelOptions {
  /** The relay, as wss://host */
  base: string;
  key: string;
  /** The relay's team code, when it has one. */
  team?: string;
  /** The phone listener every stream is joined to. */
  target: { host: string; port: number };
  makeSocket?: MakeSocket;
  /** For asking the relay why it refused; tests give their own. */
  check?: typeof fetch;
}

export class Tunnel {
  readonly room: string;
  state: TunnelState = 'connecting';
  private opts: TunnelOptions;
  private makeSocket: MakeSocket;
  private ws?: WebSocketLike;
  private streams = new Map<string, net.Socket>();
  private backoff = 1000;
  private timer?: NodeJS.Timeout;
  private ping?: NodeJS.Timeout;
  private heard = 0;
  private stopped = false;
  private check: typeof fetch;

  constructor(opts: TunnelOptions) {
    this.opts = opts;
    this.room = roomFor(opts.key);
    this.makeSocket = opts.makeSocket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
    this.check = opts.check ?? fetch;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    clearInterval(this.ping);
    this.drop();
  }

  /** How many phone streams are open right now. */
  get open(): number {
    return this.streams.size;
  }

  private connect(): void {
    // Still refused until the relay says otherwise: trying again must not look like progress.
    if (this.state !== 'refused') this.state = 'connecting';
    const team = this.opts.team ? `&team=${encodeURIComponent(this.opts.team)}` : '';
    const url = `${this.opts.base}/tunnel/${this.room}?role=computer&key=${this.opts.key}${team}`;
    let opened = false;
    let ws: WebSocketLike;
    try {
      ws = this.makeSocket(url);
    } catch {
      return this.retry();
    }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.addEventListener('open', () => {
      if (ws !== this.ws) return;
      opened = true;
      this.state = 'connected';
      this.backoff = 1000;
      this.heard = Date.now();
      clearInterval(this.ping);
      this.ping = setInterval(() => {
        if (Date.now() - this.heard > SILENT_MS) return ws.close();
        if (ws.readyState === 1) ws.send('ping');
      }, PING_MS);
      this.ping.unref?.();
    });
    ws.addEventListener('message', (event) => {
      if (ws !== this.ws) return;
      this.heard = Date.now();
      if (typeof event.data !== 'string') this.receive(new Uint8Array(event.data as ArrayBuffer));
    });
    // A refused or failed handshake raises only `error`, with no `close` after it: either ends the attempt.
    let ended = false;
    const end = () => {
      if (ended || ws !== this.ws) return;
      ended = true;
      this.drop();
      // A WebSocket cannot say why it was refused, so a connection that never opened asks.
      if (!opened) void this.refusedBy().then((refused) => (refused ? this.retry('refused') : this.retry()));
      else this.retry();
    };
    ws.addEventListener('close', end);
    ws.addEventListener('error', end);
  }

  /** Whether the relay says the team code is wrong. Any other answer, or none, is not a refusal. */
  private async refusedBy(): Promise<boolean> {
    try {
      const http = this.opts.base.replace(/^ws/, 'http');
      const res = await this.check(`${http}/team?code=${encodeURIComponent(this.opts.team ?? '')}`, { signal: AbortSignal.timeout(8_000) });
      return res.status === 403;
    } catch {
      return false;
    }
  }

  private retry(state: TunnelState = 'offline'): void {
    this.state = state;
    if (this.stopped) return;
    clearTimeout(this.timer);
    // A little randomness, so many computers do not come back at the same instant.
    // A wrong code will not fix itself, so it is asked again only now and then.
    const wait = state === 'refused' ? MAX_BACKOFF_MS : this.backoff;
    this.timer = setTimeout(() => this.connect(), wait * (0.75 + Math.random() / 2));
    this.timer.unref?.();
    this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
  }

  private drop(): void {
    clearInterval(this.ping);
    const ws = this.ws;
    this.ws = undefined;
    try {
      ws?.close();
    } catch {
      // Already gone.
    }
    for (const socket of this.streams.values()) socket.destroy();
    this.streams.clear();
  }

  private send(phone: number, stream: number, kind: number, data?: Uint8Array): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return;
    const out = new Uint8Array(9 + (data?.length ?? 0));
    const view = new DataView(out.buffer);
    view.setUint32(0, phone);
    view.setUint32(4, stream);
    out[8] = kind;
    if (data) out.set(data, 9);
    ws.send(out);
  }

  private receive(frame: Uint8Array): void {
    if (frame.length < 9) return;
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const phone = view.getUint32(0);
    const stream = view.getUint32(4);
    const kind = frame[8];
    const id = `${phone}:${stream}`;

    if (kind === GONE) {
      for (const [key, socket] of this.streams) if (key.startsWith(`${phone}:`)) socket.destroy();
      return;
    }
    if (kind === OPEN) {
      this.streams.get(id)?.destroy();
      const socket = net.connect(this.opts.target.port, this.opts.target.host);
      this.streams.set(id, socket);
      socket.on('data', (chunk: Buffer) => {
        for (let at = 0; at < chunk.length; at += MAX_CHUNK) this.send(phone, stream, DATA, chunk.subarray(at, at + MAX_CHUNK));
      });
      socket.on('error', () => socket.destroy());
      socket.on('close', () => {
        // Only if it is still this stream's socket, not one that replaced it.
        if (this.streams.get(id) !== socket) return;
        this.streams.delete(id);
        this.send(phone, stream, END);
      });
      return;
    }
    const socket = this.streams.get(id);
    if (!socket) {
      // The phone thinks this stream is open, but this end does not know it: tell it to stop.
      if (kind === DATA) this.send(phone, stream, END);
      return;
    }
    if (kind === DATA) socket.write(frame.subarray(9));
    else if (kind === END) socket.end();
  }
}
