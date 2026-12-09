// Tunnel rooms: a computer running AgentWatch keeps one WebSocket open here, and its paired phones
// reach it through this room when they are not on the same network.
//
// What passes is TLS from the phone to the computer: the relay joins the two ends and cannot read
// or change anything. A room is named by a hash of a secret only the computer has, so only that
// computer can open it; phones learn the name from the pairing code, and still need their own
// token once through. Nothing is stored. Idle sockets hibernate, which keeps it on the free plan.
//
// Frames between phone and relay:    [stream u32][kind u8][bytes]
// Frames between relay and computer: [phone u32][stream u32][kind u8][bytes]

export const OPEN = 1;
export const DATA = 2;
export const END = 3;
/** Relay to computer: this phone went away, close all its streams. Stream is 0. */
export const GONE = 4;

const MAX_PHONES = 8;
const ROOM = /^[0-9a-f]{32}$/;
const KEY = /^[0-9a-f]{64}$/;

/** The part of a hibernatable WebSocket the room uses. */
export interface Socket {
  send(data: ArrayBuffer | string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

/** The part of a Durable Object's state the room uses. */
export interface RoomState {
  acceptWebSocket(ws: Socket, tags: string[]): void;
  getWebSockets(tag?: string): Socket[];
  getTags(ws: Socket): string[];
  setWebSocketAutoResponse?(pair: unknown): void;
}

/** A room's name, from the computer's secret key: the first half of its SHA-256, in hex. */
export async function roomFor(key: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return [...new Uint8Array(digest).slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function isRoom(name: string): boolean {
  return ROOM.test(name);
}

const bytes = (data: ArrayBuffer | ArrayBufferView): Uint8Array =>
  data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

export class Room {
  private state: RoomState;

  constructor(state: RoomState) {
    this.state = state;
    // Keep-alive pings are answered without waking the room.
    const Pair = (globalThis as { WebSocketRequestResponsePair?: new (a: string, b: string) => unknown }).WebSocketRequestResponsePair;
    if (Pair) state.setWebSocketAutoResponse?.(new Pair('ping', 'pong'));
  }

  /**
   * Decides who may join. Returns the status to refuse with, or the tags to accept the socket with.
   * `room` has already been checked against the URL.
   */
  async admit(room: string, role: string | null, key: string | null): Promise<{ status: number; error: string } | { tags: string[]; phone?: number }> {
    if (role === 'computer') {
      if (!key || !KEY.test(key) || (await roomFor(key)) !== room) return { status: 403, error: 'not this room’s computer' };
      return { tags: ['computer'] };
    }
    if (role === 'phone') {
      if (!this.state.getWebSockets('computer').length) return { status: 404, error: 'the computer is not connected' };
      if (this.state.getWebSockets('phone').length >= MAX_PHONES) return { status: 429, error: 'too many phones' };
      let phone: number;
      do phone = crypto.getRandomValues(new Uint32Array(1))[0]! || 1;
      while (this.state.getWebSockets(`p${phone}`).length);
      return { tags: ['phone', `p${phone}`], phone };
    }
    return { status: 400, error: 'role must be computer or phone' };
  }

  /** Called once `admit` said yes and the socket exists. */
  join(ws: Socket, tags: string[], phone?: number): void {
    // A computer that reconnects replaces the old connection, and the phones start again.
    if (tags[0] === 'computer') {
      for (const old of this.state.getWebSockets('computer')) old.close(4000, 'replaced');
      for (const p of this.state.getWebSockets('phone')) p.close(4001, 'the computer reconnected');
    }
    this.state.acceptWebSocket(ws, tags);
    if (phone !== undefined) ws.serializeAttachment({ phone });
  }

  message(ws: Socket, message: ArrayBuffer | string): void {
    if (typeof message === 'string') return;
    const data = bytes(message);
    if (this.state.getTags(ws).includes('computer')) {
      if (data.length < 9) return;
      const phone = new DataView(data.buffer, data.byteOffset).getUint32(0);
      this.state.getWebSockets(`p${phone}`)[0]?.send(data.slice(4).buffer);
      return;
    }
    if (data.length < 5) return;
    const computer = this.state.getWebSockets('computer')[0];
    if (!computer) return ws.close(4004, 'the computer went away');
    const { phone } = ws.deserializeAttachment() as { phone: number };
    const out = new Uint8Array(data.length + 4);
    new DataView(out.buffer).setUint32(0, phone);
    out.set(data, 4);
    computer.send(out.buffer);
  }

  closed(ws: Socket): void {
    const tags = this.state.getTags(ws);
    if (tags.includes('computer')) {
      // Only if it was the current computer: a replaced one has already handed over.
      if (this.state.getWebSockets('computer').some((c) => c !== ws)) return;
      for (const p of this.state.getWebSockets('phone')) p.close(4004, 'the computer went away');
      return;
    }
    const { phone } = (ws.deserializeAttachment() as { phone?: number } | null) ?? {};
    const computer = this.state.getWebSockets('computer')[0];
    if (phone === undefined || !computer) return;
    const out = new Uint8Array(9);
    new DataView(out.buffer).setUint32(0, phone);
    out[8] = GONE;
    computer.send(out.buffer);
  }
}

/** The Durable Object Cloudflare runs, one per room. */
export class TunnelRoom {
  private room: Room;
  private state: RoomState;

  constructor(state: RoomState) {
    this.state = state;
    this.room = new Room(state);
  }

  async fetch(req: Request): Promise<Response> {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('WebSocket only', { status: 426 });
    const url = new URL(req.url);
    const room = url.pathname.split('/')[2] ?? '';
    const verdict = await this.room.admit(room, url.searchParams.get('role'), url.searchParams.get('key'));
    if ('status' in verdict) return new Response(verdict.error, { status: verdict.status });
    const { 0: client, 1: server } = new (globalThis as unknown as { WebSocketPair: new () => [WebSocket, WebSocket] }).WebSocketPair();
    this.room.join(server as unknown as Socket, verdict.tags, verdict.phone);
    return new Response(null, { status: 101, webSocket: client } as ResponseInit);
  }

  webSocketMessage(ws: Socket, message: ArrayBuffer | string) {
    this.room.message(ws, message);
  }

  webSocketClose(ws: Socket) {
    this.room.closed(ws);
  }

  webSocketError(ws: Socket) {
    this.room.closed(ws);
  }
}
