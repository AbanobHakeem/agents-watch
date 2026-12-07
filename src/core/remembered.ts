// What you decided about agents, kept in a small file so it survives a restart:
// the names you gave them, and the ones you removed.

import fs from 'node:fs';
import path from 'node:path';
import type { Store } from './store.ts';

const MAX_ENTRIES = 2000;

interface Saved {
  names?: Record<string, unknown>;
  removed?: Record<string, unknown>;
}

export class Remembered {
  private store: Store;
  private file?: string;

  /** Without a file nothing is kept between runs. */
  constructor(store: Store, file?: string) {
    this.store = store;
    this.file = file;
    if (!file) return;
    let saved: Saved = {};
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Saved;
    } catch {
      // No file yet, or a damaged one: start afresh.
    }
    for (const [id, name] of Object.entries(saved.names ?? {})) if (typeof name === 'string') store.setName(id, name);
    for (const [id, at] of Object.entries(saved.removed ?? {})) if (typeof at === 'string') store.dismiss(id, at);
  }

  setName(id: string, name: string): void {
    this.store.setName(id, name);
    this.save();
  }

  /** Hides an agent and its subagents until they do something new. Returns the ids hidden. */
  remove(id: string): string[] {
    const ids = this.store.dismissWithChildren(id);
    this.save();
    return ids;
  }

  private save(): void {
    if (!this.file) return;
    const recent = (record: Record<string, string>) => Object.fromEntries(Object.entries(record).slice(-MAX_ENTRIES));
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const data = { names: recent(this.store.allNames()), removed: recent(this.store.allDismissed()) };
    fs.writeFileSync(this.file, JSON.stringify(data, null, 2), { mode: 0o600 });
  }
}
