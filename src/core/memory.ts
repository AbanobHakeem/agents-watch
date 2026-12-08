// What the company knows (docs/COMPANY_PLAN.md, "Shared memory"): short facts and decisions that
// agents record and read, for the whole company or for one project. Kept in one SQLite file with
// full-text search, outside your repositories.

import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export const MAX_MEMORY_TEXT = 1000;
const MAX_ENTRIES = 5000;
const MAX_LOG = 2000;
const MAX_TAGS = 8;
/** Words in a search; the rest of a long question adds little. */
const MAX_TERMS = 24;
const RATE_WINDOW_MS = 10 * 60_000;
const RATE_LIMIT = 20;

export type Scope = 'company' | 'project';

export interface Entry {
  id: string;
  scope: Scope;
  /** Root folder of the project, for project entries. */
  project?: string;
  text: string;
  tags: string[];
  /** Who wrote it, as it read at the time. Yours say "You". */
  author: string;
  authorAgent?: string;
  created: string;
  updated: string;
  /** Kept at the top, and given to agents as they start. */
  pinned: boolean;
}

/** What an agent did, written up automatically. Kept apart from what was recorded on purpose. */
export interface LogEntry {
  id: string;
  agent: string;
  who: string;
  project?: string;
  text: string;
  at: string;
}

export class MemoryError extends Error {}

/** Keys and passwords do not belong in a memory that is read out to every agent. */
const SECRET =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[abprs]-[A-Za-z0-9-]{10,})|\b(password|passwd|secret|api[_ -]?key|token)\s*[:=]\s*\S{8,}/i;

/** Common words that would make everything match everything. */
const IGNORED = new Set(
  'a an and are as at be by can do does for from has have how if in is it its of on or our should that the their them then there they this to us was we what when where which who why will with you your في من على إلى عن مع هل ما هذا هذه أن إن'.split(' '),
);

/** The search words in a question, as a full-text query that matches any of them. */
export function searchQuery(text: string): string | undefined {
  const words = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  const terms = [...new Set(words.filter((w) => w.length > 1 && !IGNORED.has(w)))].slice(0, MAX_TERMS);
  // Quoted, so nothing in the question is read as query syntax. Longer words also match as a beginning.
  return terms.map((t) => (t.length > 3 ? `"${t}"*` : `"${t}"`)).join(' OR ') || undefined;
}

const clean = (text: string) => text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim();

export class Memory extends EventEmitter<{ change: [] }> {
  private db: DatabaseSync;
  private written = new Map<string, number[]>();
  private now: () => number;

  /** Without a file nothing is kept between runs. */
  constructor(file?: string, { now = Date.now }: { now?: () => number } = {}) {
    super();
    this.now = now;
    const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    if (file) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      // Made first, so only you can ever read it.
      fs.closeSync(fs.openSync(file, 'a', 0o600));
    }
    this.db = new Database(file ?? ':memory:');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS entries (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, project TEXT, text TEXT NOT NULL, tags TEXT NOT NULL,
        author TEXT NOT NULL, author_agent TEXT, created TEXT NOT NULL, updated TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(id UNINDEXED, text, tags, tokenize = 'unicode61 remove_diacritics 2');
      CREATE TABLE IF NOT EXISTS worklog (
        id TEXT PRIMARY KEY, agent TEXT NOT NULL, who TEXT NOT NULL, project TEXT, text TEXT NOT NULL, at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS logsearch USING fts5(id UNINDEXED, text, tokenize = 'unicode61 remove_diacritics 2');
    `);
  }

  close(): void {
    this.db.close();
  }

  private rows(sql: string, ...values: Array<string | number>): Entry[] {
    return (this.db.prepare(sql).all(...values) as Array<Record<string, unknown>>).map((r) => ({
      id: r.id as string,
      scope: r.scope as Scope,
      ...(r.project ? { project: r.project as string } : {}),
      text: r.text as string,
      tags: String(r.tags).split(' ').filter(Boolean),
      author: r.author as string,
      ...(r.author_agent ? { authorAgent: r.author_agent as string } : {}),
      created: r.created as string,
      updated: r.updated as string,
      pinned: !!r.pinned,
    }));
  }

  get(id: string): Entry | undefined {
    return this.rows('SELECT * FROM entries WHERE id = ?', id)[0];
  }

  /** What these agents recorded, newest first. */
  byAuthors(agents: string[], limit: number): Entry[] {
    if (!agents.length) return [];
    const marks = agents.map(() => '?').join(', ');
    return this.rows(`SELECT * FROM entries WHERE author_agent IN (${marks}) ORDER BY updated DESC, rowid DESC LIMIT ?`, ...agents, limit);
  }

  /** Pinned first, then newest. */
  list(limit = 500): Entry[] {
    return this.rows('SELECT * FROM entries ORDER BY pinned DESC, updated DESC, rowid DESC LIMIT ?', limit);
  }

  add(input: { text: string; scope: Scope; project?: string; tags?: string[]; author: string; authorAgent?: string }): Entry {
    const text = clean(input.text);
    if (!text) throw new MemoryError('there is nothing to remember');
    if (text.length > MAX_MEMORY_TEXT) {
      throw new MemoryError(`keep a memory under ${MAX_MEMORY_TEXT} characters: record the decision or fact, not the discussion`);
    }
    if (SECRET.test(text)) throw new MemoryError('that looks like a password or key. Say where it is kept instead.');
    if (input.scope === 'project' && !input.project) throw new MemoryError('the project is not known, so use the company scope');
    const project = input.scope === 'project' ? input.project! : '';

    if (input.authorAgent) {
      const recent = (this.written.get(input.authorAgent) ?? []).filter((t) => this.now() - t < RATE_WINDOW_MS);
      if (recent.length >= RATE_LIMIT) throw new MemoryError(`you have written ${RATE_LIMIT} memories in ten minutes. Wait a while.`);
      this.written.set(input.authorAgent, [...recent, this.now()]);
    }

    const at = new Date(this.now()).toISOString();
    // Saying the same thing again refreshes it rather than keeping two copies.
    const same = this.rows("SELECT * FROM entries WHERE scope = ? AND ifnull(project, '') = ? AND text = ?", input.scope, project, text)[0];
    if (same) {
      this.db.prepare('UPDATE entries SET updated = ? WHERE id = ?').run(at, same.id);
      this.emit('change');
      return { ...same, updated: at };
    }

    const tags = (input.tags ?? [])
      .map((t) => String(t).toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, '').slice(0, 30))
      .filter(Boolean)
      .slice(0, MAX_TAGS);
    const id = `m${randomBytes(4).toString('hex')}`;
    this.db
      .prepare('INSERT INTO entries (id, scope, project, text, tags, author, author_agent, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, input.scope, project || null, text, tags.join(' '), input.author, input.authorAgent ?? null, at, at);
    this.db.prepare('INSERT INTO search (id, text, tags) VALUES (?, ?, ?)').run(id, text, tags.join(' '));
    this.trim();
    this.emit('change');
    return this.get(id)!;
  }

  /** Your own corrections: the text, or whether it is pinned. */
  edit(id: string, patch: { text?: string; pinned?: boolean }): boolean {
    const entry = this.get(id);
    if (!entry) return false;
    if (patch.text !== undefined) {
      const text = clean(patch.text);
      if (!text || text.length > MAX_MEMORY_TEXT) throw new MemoryError(`write between 1 and ${MAX_MEMORY_TEXT} characters`);
      this.db.prepare('UPDATE entries SET text = ?, updated = ? WHERE id = ?').run(text, new Date(this.now()).toISOString(), id);
      this.db.prepare('UPDATE search SET text = ? WHERE id = ?').run(text, id);
    }
    if (patch.pinned !== undefined) this.db.prepare('UPDATE entries SET pinned = ? WHERE id = ?').run(patch.pinned ? 1 : 0, id);
    this.emit('change');
    return true;
  }

  remove(id: string): boolean {
    const gone = this.db.prepare('DELETE FROM entries WHERE id = ?').run(id).changes > 0;
    if (!gone) return false;
    this.db.prepare('DELETE FROM search WHERE id = ?').run(id);
    this.emit('change');
    return true;
  }

  /**
   * The entries that best match a question. `project` limits project entries to that one;
   * leave it out to search every project.
   */
  search(question: string, { scope, project, limit = 8 }: { scope?: Scope; project?: string; limit?: number } = {}): Entry[] {
    const query = searchQuery(question);
    if (!query) return [];
    const where = ['search MATCH ?'];
    const values: Array<string | number> = [query];
    if (scope) {
      where.push('e.scope = ?');
      values.push(scope);
    }
    if (project !== undefined) {
      where.push("(e.scope = 'company' OR e.project = ?)");
      values.push(project);
    }
    return this.rows(
      `SELECT e.* FROM search JOIN entries e ON e.id = search.id WHERE ${where.join(' AND ')}
       ORDER BY bm25(search), e.updated DESC LIMIT ?`,
      ...values,
      limit,
    );
  }

  /** What an agent should know as it starts on a project: pinned entries, then the newest. */
  essentials(project: string | undefined, limit = 8): Entry[] {
    return this.rows(
      "SELECT * FROM entries WHERE scope = 'company' OR project = ? ORDER BY pinned DESC, updated DESC, rowid DESC LIMIT ?",
      project ?? '',
      limit,
    );
  }

  private logRows(sql: string, ...values: Array<string | number>): LogEntry[] {
    return (this.db.prepare(sql).all(...values) as Array<Record<string, unknown>>).map((r) => ({
      id: r.id as string,
      agent: r.agent as string,
      who: r.who as string,
      ...(r.project ? { project: r.project as string } : {}),
      text: r.text as string,
      at: r.at as string,
    }));
  }

  /** Add to the work log. Lines that look like they hold a password or key are left out. */
  log(entry: { agent: string; who: string; project?: string; text: string }): void {
    const text = clean(entry.text)
      .split('\n')
      .filter((line) => !SECRET.test(line))
      .join('\n')
      .slice(0, MAX_MEMORY_TEXT);
    if (!text) return;
    const id = `w${randomBytes(5).toString('hex')}`;
    this.db
      .prepare('INSERT INTO worklog (id, agent, who, project, text, at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, entry.agent, entry.who.slice(0, 80), entry.project ?? null, text, new Date(this.now()).toISOString());
    this.db.prepare('INSERT INTO logsearch (id, text) VALUES (?, ?)').run(id, text);
    for (const old of this.logRows('SELECT * FROM worklog ORDER BY at DESC, rowid DESC LIMIT -1 OFFSET ?', MAX_LOG)) this.dropLog(old.id);
    this.emit('change');
  }

  /** Newest first. */
  workLog(limit = 100): LogEntry[] {
    return this.logRows('SELECT * FROM worklog ORDER BY at DESC, rowid DESC LIMIT ?', limit);
  }

  logBy(agents: string[], limit: number): LogEntry[] {
    if (!agents.length) return [];
    const marks = agents.map(() => '?').join(', ');
    return this.logRows(`SELECT * FROM worklog WHERE agent IN (${marks}) ORDER BY at DESC, rowid DESC LIMIT ?`, ...agents, limit);
  }

  searchLog(question: string, { project, limit = 5 }: { project?: string; limit?: number } = {}): LogEntry[] {
    const query = searchQuery(question);
    if (!query) return [];
    const only = project === undefined ? '' : ' AND w.project = ?';
    return this.logRows(
      `SELECT w.* FROM logsearch JOIN worklog w ON w.id = logsearch.id WHERE logsearch MATCH ?${only} ORDER BY bm25(logsearch), w.at DESC LIMIT ?`,
      ...[query, ...(project === undefined ? [] : [project]), limit],
    );
  }

  private dropLog(id: string): boolean {
    const gone = this.db.prepare('DELETE FROM worklog WHERE id = ?').run(id).changes > 0;
    this.db.prepare('DELETE FROM logsearch WHERE id = ?').run(id);
    return gone;
  }

  removeLog(id: string): boolean {
    const gone = this.dropLog(id);
    if (gone) this.emit('change');
    return gone;
  }

  clearLog(): void {
    this.db.exec('DELETE FROM worklog; DELETE FROM logsearch;');
    this.emit('change');
  }

  /** The whole memory as Markdown, to read or keep elsewhere. */
  toMarkdown(): string {
    const entries = this.list(MAX_ENTRIES);
    const groups = new Map<string, Entry[]>();
    for (const e of entries) {
      const heading = e.scope === 'company' ? 'Company' : `Project: ${e.project}`;
      groups.set(heading, [...(groups.get(heading) ?? []), e]);
    }
    const body = [...groups]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([heading, list]) => {
        const lines = list.map((e) => `- ${e.text.replace(/\n/g, '\n  ')} _(${e.author}, ${e.updated.slice(0, 10)}${e.pinned ? ', pinned' : ''})_`);
        return `## ${heading}\n\n${lines.join('\n')}`;
      });
    const log = this.workLog(MAX_LOG).map((e) => `- ${e.at.slice(0, 10)}, ${e.who}: ${e.text.replace(/\n/g, '\n  ')}`);
    if (log.length) body.push(`## Work log\n\n${log.join('\n')}`);
    return `# AgentWatch shared memory\n\n${body.join('\n\n') || 'Nothing yet.'}\n`;
  }

  private trim(): void {
    // Pinned entries are never dropped to make room.
    const over = (this.db.prepare('SELECT count(*) AS n FROM entries').get() as { n: number }).n - MAX_ENTRIES;
    if (over <= 0) return;
    for (const { id } of this.rows('SELECT * FROM entries WHERE pinned = 0 ORDER BY updated LIMIT ?', over)) {
      this.db.prepare('DELETE FROM entries WHERE id = ?').run(id);
      this.db.prepare('DELETE FROM search WHERE id = ?').run(id);
    }
  }
}
