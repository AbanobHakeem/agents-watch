import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('./fixtures/close-terminal.ts', import.meta.url));

// Run apart, because what matters is what it prints and whether it can exit afterwards.
for (const mode of ['ended', 'running']) {
  test(`closing a terminal whose program is ${mode} leaves no error behind`, () => {
    const run = spawnSync(process.execPath, [helper, mode], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(run.status, 0, `${run.error?.message ?? ''}\n${run.stderr}`);
    assert.doesNotMatch(run.stderr, /Error|AttachConsole/);
    assert.match(run.stdout, /closed/);
  });
}
