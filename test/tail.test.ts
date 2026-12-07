import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { LineTail } from '../src/adapters/tail.ts';

test('follows appended lines, holds back partial lines, restarts on truncation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-tail-'));
  const file = path.join(dir, 't.jsonl');
  const lines: string[] = [];
  const tail = new LineTail(file, (l) => lines.push(l));

  await tail.read(); // missing file is fine
  await fs.writeFile(file, 'one\r\ntwo\nthr');
  await tail.read();
  assert.deepEqual(lines, ['one', 'two']);

  await fs.appendFile(file, 'ee — ü\n');
  await tail.read();
  assert.deepEqual(lines, ['one', 'two', 'three — ü']);

  await fs.writeFile(file, 'new\n');
  await tail.read();
  assert.deepEqual(lines.at(-1), 'new');

  await fs.rm(dir, { recursive: true, force: true });
});
