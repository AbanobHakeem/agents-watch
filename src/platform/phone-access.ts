// Phone access, turned on and off while AgentWatch runs. It owns what goes with it: the paired
// devices, the tunnel through the relay, and push notifications. The choice is remembered in
// phone.json, so the next start comes back the way you left it.

import fs from 'node:fs';
import path from 'node:path';
import { Devices } from '../core/devices.ts';
import type { PhoneOptions } from '../server.ts';
import { certificateFor } from './certificate.ts';
import { choosePhoneAddress } from './network.ts';
import { PushNotifier } from './push.ts';
import { Tunnel, tunnelBase, tunnelKey } from './tunnel.ts';

export interface PhoneAccessOptions {
  dataDir: string;
  /** The relay, when there is one: it wakes phones and carries the tunnel. */
  relay?: string;
  port: number;
  /** How many agents need you now. */
  count: () => number;
  /** An address named with --phone, instead of choosing. */
  address?: string;
  env?: NodeJS.ProcessEnv;
}

export class PhoneAccess {
  readonly devices: Devices;
  private o: PhoneAccessOptions;
  private file: string;
  private tunnel?: Tunnel;
  private push?: PushNotifier;

  constructor(options: PhoneAccessOptions) {
    this.o = options;
    this.file = path.join(options.dataDir, 'phone.json');
    this.devices = new Devices(path.join(options.dataDir, 'devices.json'));
  }

  private read(): { on?: boolean; team?: string } {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return {};
    }
  }

  /** Whether it was left on. */
  get remembered(): boolean {
    return this.read().on === true;
  }

  /** The relay's team code, from AW_TEAM_CODE or what was entered on the page. */
  get team(): string | undefined {
    const given = (this.o.env ?? process.env).AW_TEAM_CODE || this.read().team;
    return given || undefined;
  }

  private remember(on: boolean, team = this.read().team): void {
    fs.mkdirSync(this.o.dataDir, { recursive: true });
    // The code is a shared secret among your team, not a password: kept readable by you only.
    fs.writeFileSync(this.file, JSON.stringify({ on, ...(team && { team }) }) + '\n', { mode: 0o600 });
  }

  /**
   * The address to listen on. A private network address when there is exactly one (the phone
   * then connects directly at home); otherwise this computer alone, and the relay carries the
   * phone in. Without a relay there is nothing else to do but ask.
   */
  private address(): string {
    try {
      return choosePhoneAddress(this.o.address);
    } catch (err) {
      if (this.o.address || !this.o.relay || this.o.env?.AW_TUNNEL === 'off') throw err;
      return '127.0.0.1';
    }
  }

  /** Starts what phone access needs and says how to listen. */
  async enable(team?: string): Promise<PhoneOptions> {
    // A code typed on the page is kept; without one, the one from before (or none) stays.
    const kept = team?.trim() || this.read().team;
    this.disable();
    const host = this.address();
    const certificate = certificateFor(host, this.o.dataDir);
    const { relay } = this.o;
    const env = this.o.env ?? process.env;
    const tunnel =
      relay && env.AW_TUNNEL !== 'off'
        ? new Tunnel({ base: tunnelBase(relay), key: tunnelKey(this.o.dataDir), target: { host, port: this.o.port }, team: env.AW_TEAM_CODE || kept })
        : undefined;
    this.tunnel = tunnel;
    tunnel?.start();
    if (relay) this.push = new PushNotifier(this.devices, relay, this.o.count, fetch, 500, () => this.team);
    this.remember(true, kept);
    return {
      host,
      port: this.o.port,
      certificate,
      devices: this.devices,
      tunnel: tunnel && { room: tunnel.room, relay: new URL(relay!).host, state: () => tunnel.state },
    };
  }

  /** Stops the tunnel and push, and remembers that it is off (the team code stays). */
  disable(): void {
    this.tunnel?.stop();
    this.push?.stop();
    this.tunnel = undefined;
    this.push = undefined;
    this.remember(false);
  }

  /** Stops without changing what is remembered: for shutting down. */
  close(): void {
    this.tunnel?.stop();
    this.push?.stop();
  }

  /** Something that might change how many agents need you. */
  changed(): void {
    this.push?.changed();
  }
}
