// Push notifications for the phone app. When more agents need you than a moment ago, this asks
// the relay to wake each paired phone. The push carries nothing about your agents: the phone
// shows "An agent needs you" and asks this computer for the rest over its own connection.
// Only the phones' push IDs go to the relay (and through it to Google's Firebase).

import type { Devices } from '../core/devices.ts';

/** AgentWatch's relay. Set AW_PUSH_URL to use your own, or AW_PUSH=off for none. */
export const DEFAULT_RELAY = 'https://agentwatch-push.abanobmagdyhakeem.workers.dev/';

export function pushRelay(env = process.env): string | undefined {
  if (env.AW_PUSH === 'off') return undefined;
  return env.AW_PUSH_URL || DEFAULT_RELAY || undefined;
}

type Send = (url: string, init: RequestInit) => Promise<{ status: number }>;

export class PushNotifier {
  private last = 0;
  private timer?: NodeJS.Timeout;
  private devices: Devices;
  private relay: string;
  private count: () => number;
  private send: Send;
  private settleMs: number;
  private team: () => string | undefined;

  /** `count` says how many agents need you now. Changes come in bursts: it counts once they settle. */
  constructor(devices: Devices, relay: string, count: () => number, send: Send = fetch, settleMs = 500, team: () => string | undefined = () => undefined) {
    this.team = team;
    this.devices = devices;
    this.relay = relay;
    this.count = count;
    this.send = send;
    this.settleMs = settleMs;
  }

  /** Call on any change that might change the count. */
  changed(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.check(), this.settleMs);
    this.timer.unref?.();
  }

  async check(): Promise<void> {
    const now = this.count();
    const more = now > this.last;
    this.last = now;
    if (more) await this.wakeAll();
  }

  async wakeAll(): Promise<void> {
    await Promise.all(this.devices.pushTokens().map((token) => this.wake(token)));
  }

  private async wake(token: string): Promise<void> {
    try {
      const res = await this.send(this.relay, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(this.team() && { 'X-Team-Code': this.team()! }) },
        body: JSON.stringify({ token }),
        signal: AbortSignal.timeout(10_000),
      });
      // Firebase no longer knows this phone: the app was uninstalled or its data cleared.
      if (res.status === 404 || res.status === 410) this.devices.dropPushToken(token);
    } catch {
      // No internet right now. The phone still finds out when it next looks.
    }
  }

  stop(): void {
    clearTimeout(this.timer);
  }
}
