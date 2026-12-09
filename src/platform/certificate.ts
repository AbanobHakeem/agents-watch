// The phone's connection is encrypted with a certificate this computer makes for itself.

import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface Certificate {
  key: string;
  cert: string;
  /** SHA-256, to compare with what the phone's browser shows. */
  fingerprint: string;
}

const DAYS = 825; // the longest iPhones accept
const RENEW_BEFORE_MS = 30 * 24 * 60 * 60_000;

/** Git for Windows brings openssl but does not put it on PATH. */
function opensslCommands(): string[] {
  const git = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
    .filter((dir): dir is string => !!dir)
    .map((dir) => path.join(dir, 'Git', 'usr', 'bin', 'openssl.exe'));
  return ['openssl', ...(process.platform === 'win32' ? git : [])];
}

function load(keyFile: string, certFile: string, address: string): Certificate | undefined {
  try {
    const key = fs.readFileSync(keyFile, 'utf8');
    const cert = fs.readFileSync(certFile, 'utf8');
    const parsed = new X509Certificate(cert);
    // Kept while this computer moves between networks: a new certificate would mean pairing again.
    if (!(parsed.checkIP(address) || parsed.checkIP('127.0.0.1')) || Date.parse(parsed.validTo) - Date.now() < RENEW_BEFORE_MS) return undefined;
    return { key, cert, fingerprint: parsed.fingerprint256 };
  } catch {
    return undefined;
  }
}

/** The saved certificate for this address (or for 127.0.0.1, which every one made now covers), or a new one. */
export function certificateFor(address: string, dir: string): Certificate {
  const keyFile = path.join(dir, 'phone-key.pem');
  const certFile = path.join(dir, 'phone-cert.pem');
  const saved = load(keyFile, certFile, address);
  if (saved) return saved;

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Made first, so the key is never readable by others, not even briefly.
  fs.rmSync(keyFile, { force: true });
  fs.writeFileSync(keyFile, '', { mode: 0o600 });
  const args = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', String(DAYS), '-subj', '/CN=AgentWatch'];
  args.push('-addext', `subjectAltName=IP:${address}${address === '127.0.0.1' ? '' : ',IP:127.0.0.1'}`, '-addext', 'extendedKeyUsage=serverAuth');
  args.push('-keyout', keyFile, '-out', certFile);

  let failure = 'openssl is not installed';
  for (const command of opensslCommands()) {
    try {
      execFileSync(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      const made = load(keyFile, certFile, address);
      if (made) return made;
      failure = 'openssl made a certificate that cannot be used';
    } catch (err) {
      const { code, stderr } = err as NodeJS.ErrnoException & { stderr?: Buffer };
      if (code !== 'ENOENT') failure = stderr?.toString().trim() || (err as Error).message;
    }
  }
  throw new Error(`could not make a certificate: ${failure}`);
}
