// Claude Code runs this before tools (PreToolUse) and when it is about to ask you
// something (PermissionRequest). It asks AgentWatch and prints the answer.
//
// Whatever goes wrong, it prints nothing and exits 0, which leaves Claude's normal
// behaviour in place. It must never block tools or approve anything on its own.

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { sign, signatureMatches } from './platform/hook-signature.ts';
import { readServiceFile } from './platform/runtime.ts';

const MAX_STRING = 200_000;

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const service = readServiceFile();
  if (!service || !running(service.pid) || new URL(service.url).hostname !== '127.0.0.1') return;

  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  // Very large file contents are cut; AgentWatch will not offer to approve what it cannot show.
  const body = JSON.stringify(JSON.parse(input), (_key, v) =>
    typeof v === 'string' && v.length > MAX_STRING ? `${v.slice(0, MAX_STRING)}…[cut]` : v,
  );
  const nonce = randomBytes(16).toString('hex');

  const reply = await new Promise<string>((resolve, reject) => {
    const req = http.request(
      new URL('/api/hook', service.url),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-aw-nonce': nonce,
          'x-aw-signature': sign(service.adminToken, 'request', nonce, body),
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          const genuine = signatureMatches(res.headers['x-aw-signature'], sign(service.adminToken, 'reply', nonce, text));
          resolve(res.statusCode === 200 && genuine ? text : '');
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(body);
  });
  if (reply) process.stdout.write(reply);
}

main().catch(() => {});
