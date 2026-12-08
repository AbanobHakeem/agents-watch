// Phones you have paired. Each gets its own token, which you can take away again.
// Only a fingerprint of the token is stored, and the file is read once at start.

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

const PAIRING_MS = 5 * 60_000;
const MAX_WRONG = 10;
const MAX_DEVICES = 20;

export interface Device {
  id: string;
  name: string;
  pairedAt: string;
}

interface Stored extends Device {
  tokenHash: string;
  /** The phone app's push ID, given by Firebase, when it has one. */
  pushToken?: string;
}

const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

export class Devices extends EventEmitter<{ revoked: [string] }> {
  private file?: string;
  private now: () => number;
  private devices: Stored[] = [];
  private pairing?: { codeHash: string; until: number; wrong: number };

  constructor(file?: string, now: () => number = Date.now) {
    super();
    this.file = file;
    this.now = now;
    if (!file) return;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8')).devices;
      this.devices = saved.filter((d: Stored) => typeof d?.id === 'string' && typeof d.tokenHash === 'string');
    } catch {
      // None paired yet, or the file is damaged: pair again.
    }
  }

  list(): Device[] {
    return this.devices.map(({ id, name, pairedAt }) => ({ id, name, pairedAt }));
  }

  /** A code that pairs one phone, for a few minutes. Making a new one cancels the last. */
  startPairing(): { code: string; expiresAt: string } {
    const code = crypto.randomBytes(16).toString('hex');
    const until = this.now() + PAIRING_MS;
    this.pairing = { codeHash: hash(code), until, wrong: 0 };
    return { code, expiresAt: new Date(until).toISOString() };
  }

  /** Exchange the code for a token. Undefined when the code is wrong, used or too old. */
  redeem(code: string, name: string): string | undefined {
    const pairing = this.pairing;
    if (!pairing || this.now() > pairing.until || this.devices.length >= MAX_DEVICES) return undefined;
    if (hash(code) !== pairing.codeHash) {
      if (++pairing.wrong >= MAX_WRONG) this.pairing = undefined;
      return undefined;
    }
    this.pairing = undefined;
    const token = crypto.randomBytes(32).toString('hex');
    this.devices.push({
      id: crypto.randomBytes(8).toString('hex'),
      name: name.replace(/[^\p{L}\p{N} .()-]/gu, '').slice(0, 40) || 'Phone',
      pairedAt: new Date(this.now()).toISOString(),
      tokenHash: hash(token),
    });
    this.save();
    return token;
  }

  /** The id of the device this token belongs to. */
  verify(token: string | null | undefined): string | undefined {
    if (!token) return undefined;
    const given = hash(token);
    return this.devices.find((d) => d.tokenHash === given)?.id;
  }

  setPushToken(id: string, pushToken: string): void {
    const device = this.devices.find((d) => d.id === id);
    if (!device || device.pushToken === pushToken) return;
    // One phone, one ID: a reinstalled app may hand the same ID to a new pairing.
    for (const d of this.devices) if (d.pushToken === pushToken) delete d.pushToken;
    device.pushToken = pushToken;
    this.save();
  }

  /** Forgets a push ID Firebase no longer knows, for example after the app was uninstalled. */
  dropPushToken(pushToken: string): void {
    const device = this.devices.find((d) => d.pushToken === pushToken);
    if (!device) return;
    delete device.pushToken;
    this.save();
  }

  pushTokens(): string[] {
    return this.devices.flatMap((d) => (d.pushToken ? [d.pushToken] : []));
  }

  revoke(id: string): boolean {
    const before = this.devices.length;
    this.devices = this.devices.filter((d) => d.id !== id);
    if (this.devices.length === before) return false;
    this.save();
    this.emit('revoked', id);
    return true;
  }

  private save(): void {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ devices: this.devices }, null, 2), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
  }
}
