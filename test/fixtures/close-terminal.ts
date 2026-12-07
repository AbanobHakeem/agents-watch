// Used by pty.test.ts. Starts a program in a terminal, then closes the terminal twice.

import os from 'node:os';
import { spawnPty } from '../../src/platform/pty.ts';

const ended = process.argv[2] === 'ended';
const program = ended ? "console.log('re' + 'ady')" : "console.log('re' + 'ady'); setInterval(() => {}, 1000)";
const pty = spawnPty({ command: process.execPath, args: ['-e', program], cwd: os.tmpdir(), cols: 80, rows: 24 });

let output = '';
let asked = false;
const close = () => {
  pty.kill();
  pty.kill(true);
};
pty.onData((data) => {
  output += data;
  if (!ended && !asked && output.includes('ready')) {
    asked = true;
    close();
  }
});
pty.onExit(() => {
  if (ended) close();
  console.log('closed');
});
