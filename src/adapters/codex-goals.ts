// Codex's goals live in a small SQLite database. Opened read-only, with Node's built-in SQLite.

import fs from 'node:fs';
import { createRequire } from 'node:module';

/** Goal text by thread id. Undefined when it cannot be read right now. */
export function readGoals(file: string): Map<string, string> | undefined {
  if (!fs.existsSync(file)) return new Map();
  try {
    // Loaded only when there is a database, so others never see Node's "experimental" notice.
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = db.prepare('SELECT thread_id, objective, status FROM thread_goals').all();
      return new Map(
        rows.map((r) => {
          const status = String(r.status).replace(/_/g, ' ');
          return [String(r.thread_id), status === 'active' ? String(r.objective) : `${r.objective} (${status})`];
        }),
      );
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}
