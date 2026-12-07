// Antigravity's SQLite files, opened read-only.

import fs from 'node:fs';
import { createRequire } from 'node:module';
import { workspaceFromBlob } from './antigravity-parse.ts';

/** Runs one query. Undefined means missing, busy or not the expected shape: try again later. */
function query(file: string, sql: string): Record<string, unknown>[] | undefined {
  if (!fs.existsSync(file)) return undefined;
  try {
    // Loaded only when needed: node:sqlite prints an "experimental" warning on some Node versions.
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare(sql).all() as Record<string, unknown>[];
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

export function readWorkspace(file: string): string | undefined {
  const blob = query(file, "SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")?.[0]?.data;
  return blob instanceof Uint8Array ? workspaceFromBlob(blob) : undefined;
}

export function readSummaries(file: string): Record<string, unknown>[] | undefined {
  return query(
    file,
    `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, status,
            parent_conversation_id, agent_name, not_fully_idle, killed
       FROM conversation_summaries`,
  );
}
