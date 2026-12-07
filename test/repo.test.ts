import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { repoRoot } from '../src/platform/repo.ts';

test('finds the repository root, and groups a linked worktree with its main repository', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-repo-'));
  const repo = path.join(root, 'shop-api');
  const nested = path.join(repo, 'app', 'Models');
  const worktreeGit = path.join(repo, '.git', 'worktrees', 'fix');
  const worktree = path.join(root, 'shop-api-fix');
  await fs.mkdir(nested, { recursive: true });
  await fs.mkdir(worktreeGit, { recursive: true });
  await fs.mkdir(worktree);
  await fs.writeFile(path.join(worktree, '.git'), `gitdir: ${worktreeGit}\n`);

  assert.equal(repoRoot(nested), repo);
  assert.equal(repoRoot(worktree), repo);
  assert.equal(repoRoot('relative/path'), undefined);

  await fs.rm(root, { recursive: true, force: true });
});
