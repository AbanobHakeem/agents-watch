// Lists folders for the "New agent" picker. A browser cannot tell a page the full path of a
// folder you pick, so the service shows its own. Names only: no file contents, no files.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MAX = 500;

export interface FolderList {
  path: string;
  parent?: string;
  home: string;
  folders: string[];
  /** Disk drives, on Windows. */
  roots?: string[];
}

async function drives(): Promise<string[]> {
  const found: string[] = [];
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = `${letter}:\\`;
    if (await fs.access(root).then(() => true, () => false)) found.push(root);
  }
  return found;
}

export async function listFolders(requested: string | null, showHidden = false): Promise<FolderList> {
  const home = os.homedir();
  const dir = path.resolve(requested && path.isAbsolute(requested) ? requested : home);
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const folders = entries
    .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && (showHidden || !e.name.startsWith('.')))
    .map((e) => e.name);
  // A link counts only if it leads to a folder.
  const checked = await Promise.all(
    folders.map(async (name) => ((await fs.stat(path.join(dir, name)).catch(() => undefined))?.isDirectory() ? name : '')),
  );
  const parent = path.dirname(dir);
  return {
    path: dir,
    parent: parent === dir ? undefined : parent,
    home,
    folders: checked.filter(Boolean).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })).slice(0, MAX),
    roots: process.platform === 'win32' ? await drives() : undefined,
  };
}
