// The hook and the service prove to each other that they know the token in the service file,
// without sending it. Something else listening on the port cannot answer "allow".

import crypto from 'node:crypto';

export function sign(token: string, direction: 'request' | 'reply', nonce: string, body: string): string {
  return crypto.createHmac('sha256', token).update(`${direction}\n${nonce}\n${body}`).digest('hex');
}

export function signatureMatches(given: unknown, expected: string): boolean {
  if (typeof given !== 'string' || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
