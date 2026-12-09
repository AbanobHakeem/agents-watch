// Which of this computer's addresses a phone may connect to: private ones only.

import os from 'node:os';

/** Home and office networks, and the range Tailscale uses. Never a public address. */
export function isPrivateAddress(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || !parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** Interfaces of containers and virtual machines, which a phone cannot reach. */
const VIRTUAL = /^(docker|br-|veth|virbr|vboxnet|vmnet|vEthernet)/i;

export function phoneAddresses(interfaces = os.networkInterfaces()): string[] {
  return Object.entries(interfaces)
    .filter(([name]) => !VIRTUAL.test(name))
    .flatMap(([, list]) => list ?? [])
    .filter((a) => a.family === 'IPv4' && !a.internal && isPrivateAddress(a.address))
    .map((a) => a.address);
}

/** Tailscale's range: such an address reaches this computer from anywhere the phone is signed in. */
export function isTailscaleAddress(address: string): boolean {
  const [a, b] = address.split('.').map(Number) as [number, number];
  return isPrivateAddress(address) && a === 100 && b >= 64 && b <= 127;
}

/**
 * The address asked for, or the only suitable one. With Tailscale on, its address wins: it works
 * at home and away, where the Wi-Fi address works only at home. Throws with what to do otherwise.
 */
export function choosePhoneAddress(wanted: string | undefined, found = phoneAddresses()): string {
  if (wanted) {
    // 127.0.0.1 listens for this computer alone: only the relay can bring a phone in.
    if (wanted !== '127.0.0.1' && !isPrivateAddress(wanted)) throw new Error(`${wanted} is not a private network address`);
    return wanted;
  }
  if (found.length === 1) return found[0]!;
  const tailscale = found.filter(isTailscaleAddress);
  if (tailscale.length === 1) return tailscale[0]!;
  if (!found.length) throw new Error('no private network found: connect to Wi-Fi or a private network first');
  throw new Error(`several networks found, name one: --phone ${found.join(' or --phone ')}`);
}
