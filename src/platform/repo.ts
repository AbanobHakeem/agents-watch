// Which git repository a folder belongs to. Reads .git directly, so git need not be installed.

import fs from 'node:fs';
import path from 'node:path';

const cache = new Map<string, string | undefined>();

export function repoRoot(cwd: string): string | undefined {
  if (!cache.has(cwd)) cache.set(cwd, find(cwd));
  return cache.get(cwd);
}

function find(start: string): string | undefined {
  if (!path.isAbsolute(start)) return undefined;
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, '.git');
    try {
      return fs.statSync(dotGit).isDirectory() ? dir : mainRepoOf(dir, dotGit);
    } catch {
      // No .git here: try the parent.
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** In a linked worktree .git is a file pointing into the main repository: group them together. */
function mainRepoOf(dir: string, dotGit: string): string {
  try {
    const gitDir = fs.readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
    if (gitDir) {
      const full = path.resolve(dir, gitDir);
      if (path.basename(path.dirname(full)) === 'worktrees') return path.resolve(full, '..', '..', '..');
    }
  } catch {
    // Unreadable: treat the folder as its own repository.
  }
  return dir;
}
