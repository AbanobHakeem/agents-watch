// Runs one prompt through the model chosen for the work log, and nothing else: no tools, no hooks,
// no saved session. The prompt holds what agents did, which must not be able to make anything happen.

import { spawn } from 'node:child_process';
import fs from 'node:fs';

const TIMEOUT_MS = 2 * 60_000;
const MAX_ANSWER = 4000;

/** The flags that make `claude -p` a plain question to a model. The prompt goes on stdin. */
export const claudeArgs = (platform = process.platform) => [
  '-p',
  '--model',
  'haiku',
  '--safe-mode',
  '--no-session-persistence',
  // On Windows it is started through a shell, which would drop an empty argument.
  '--tools',
  platform === 'win32' ? '""' : '',
];

function claude(prompt: string, cwd: string): Promise<string> {
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  return new Promise((resolve, reject) => {
    const child = spawn('claude', claudeArgs(), {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
      timeout: TIMEOUT_MS,
      windowsHide: true,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out = (out + c).slice(0, MAX_ANSWER)));
    child.stderr.on('data', (c) => (err = (err + c).slice(-500)));
    child.on('error', (e) => reject(new Error(`could not run claude: ${e.message}`)));
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`claude failed: ${(err || out).trim() || `exit ${code}`}`))));
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

async function ollama(url: string, model: string, prompt: string): Promise<string> {
  const res = await fetch(`${url.replace(/\/$/, '')}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], stream: false, think: false }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Ollama answered ${res.status}`);
  const data = (await res.json()) as { message?: { content?: string } };
  return (data.message?.content ?? '').slice(0, MAX_ANSWER);
}

export function summarizer(modelUrl: string, cwd: string) {
  return (by: string, prompt: string): Promise<string> =>
    by === 'claude' ? claude(prompt, cwd) : ollama(modelUrl, by.replace(/^ollama:/, ''), prompt);
}
