// Gives a message to a Codex session open somewhere else, with Codex's own `codex queue`.
//
// The text is written by another agent, so it is passed as one argument and never through a shell.
// Where `codex` is only a script launcher (some Windows installs), starting it fails and the message
// stays in the inbox.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const THREAD = /^codex:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export type Send = (text: string) => Promise<void>;

/** A way to queue a message for this agent, if its session is open right now. */
export function codexQueue(root: string, command = 'codex'): (agentId: string) => Send | undefined {
  return (agentId) => {
    const thread = agentId.match(THREAD)?.[1];
    // Codex keeps this file while a session is open. A closed one would not see the message.
    if (!thread || !fs.existsSync(path.join(root, 'thread-writer-locks', `${thread}.lock`))) return undefined;
    return (text) =>
      new Promise((resolve, reject) => {
        const options = { env: { ...process.env, CODEX_HOME: root }, timeout: 30_000, windowsHide: true };
        execFile(command, ['queue', `--thread=${thread}`, `--message=${text}`], options, (err) => (err ? reject(err) : resolve()));
      });
  };
}
