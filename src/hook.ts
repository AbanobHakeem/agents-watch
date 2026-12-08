// Claude Code runs this before tools (PreToolUse) and when it is about to ask you
// something (PermissionRequest). It asks AgentWatch and prints the answer.
//
// With the company installed it also runs as a session starts, and in the background as a
// turn ends (Stop), where it waits for a colleague's message and then wakes Claude.
//
// Antigravity runs it too, as a turn ends, to be told of mail. It expects JSON back either way.
//
// Whatever goes wrong, it prints nothing and exits 0, which leaves Claude's normal
// behaviour in place. It must never block tools or approve anything on its own.

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { sign, signatureMatches } from './platform/hook-signature.ts';
import { readServiceFile } from './platform/runtime.ts';

const antigravity = process.argv[2] === 'antigravity-stop';
let answered = false;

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
  const parsed = JSON.parse(input);
  if (antigravity) parsed.hook_event_name = 'AntigravityStop';
  const stop = parsed.hook_event_name === 'Stop';
  // Which Claude is asking, so a one-shot run is never kept waiting.
  if (stop) parsed.aw_pid = process.ppid;
  const body = JSON.stringify(parsed, (_key, v) =>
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
  if (!reply) return;
  if (!stop) {
    answered = true;
    return void process.stdout.write(reply);
  }
  // Exit code 2 is what wakes Claude; what is written to stderr is what it is told.
  const { wake } = JSON.parse(reply);
  if (typeof wake !== 'string') return;
  process.stderr.write(wake);
  process.exitCode = 2;
}

main()
  .catch(() => {})
  .finally(() => {
    // Antigravity wants an answer even when there is nothing to say. An empty one lets it stop.
    if (antigravity && !answered) process.stdout.write('{}');
  });
