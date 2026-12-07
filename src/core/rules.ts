// What Claude may do without asking, what it must ask about, and what is refused.
// A reminder and a convenience, not a sandbox: a determined command can be written
// so that no text pattern recognises it.

import fs from 'node:fs';
import path from 'node:path';

export type Action = 'allow' | 'ask' | 'deny';

export interface Rule {
  action: Action;
  /** Tool name, several joined by "|", or "*". */
  tool: string;
  /** Pattern with "*", checked against the command, file path or address. */
  match: string;
}

/** Tools whose input is a command line. On Windows, Claude Code has a PowerShell tool beside Bash. */
export const isShell = (tool: string) => tool === 'Bash' || tool === 'PowerShell';

const FILES = 'Read|Edit|Write|NotebookEdit';
const CHANGES = 'Edit|Write|NotebookEdit';
const ask = (tool: string, match: string): Rule => ({ action: 'ask', tool, match });

/** From the operating plan: a human approves migrations, deploys, secrets and anything hard to undo. */
export const DEFAULT_RULES: Rule[] = [
  ask('Bash', 'git push*'),
  ask('Bash', 'git -C * push*'),
  ask('Bash', 'rm -rf*'),
  ask('Bash', 'rm -fr*'),
  ask('Bash', '*artisan migrate*'),
  ask('Bash', '*migrate deploy*'),
  ask('Bash', '*db:migrate*'),
  ask('Bash', 'npm run deploy*'),
  ask('Bash', '*terraform apply*'),
  ask('Bash', '*kubectl apply*'),
  ask(FILES, '*.env'),
  ask(FILES, '*.env.*'),
  ask(FILES, '*.pem'),
  ask(FILES, '*id_rsa*'),
  ask('Bash', 'gh pr merge*'),
  ...['Remove-Item', 'rm', 'ri', 'del', 'rmdir'].map((name) => ask('PowerShell', `${name} *-Recurse*`)),
  // Changes (not reads) to authentication, payments, secrets and migrations.
  ...['*/auth/*', '*authentication*', '*payment*', '*billing*', '*secret*', '*credential*', '*/migrations/*'].map((match) =>
    ask(CHANGES, match),
  ),
];

/** Changing these would change what gets approved, so no "allow" rule covers them. */
const PROTECTED = /\.agentwatch|\.claude[\\/]settings(\.local)?\.json/i;
const COMPOUND = /[;&|`<>\n]|\$\(/;
/** PowerShell also runs what is inside brackets and braces. */
const COMPOUND_POWERSHELL = /[;&|`<>\n(){}]/;

function subjectOf(tool: string, input: Record<string, unknown>): string {
  const text = input.command ?? input.file_path ?? input.notebook_path ?? input.url ?? input.path;
  if (typeof text !== 'string') return JSON.stringify(input);
  // One kind of slash, so the same patterns work on Windows.
  return isShell(tool) ? text.trim() : path.normalize(text).replace(/\\/g, '/');
}

function glob(pattern: string, ignoreCase: boolean): RegExp {
  const body = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\S]*');
  return new RegExp(`^${body}$`, ignoreCase ? 'i' : '');
}

function matches(rule: Rule, tool: string, subject: string): boolean {
  const tools = rule.tool.split('|');
  // Asking about and refusing a Bash command covers the same command in PowerShell. Allowing does not.
  const covered = tools.includes(tool) || (rule.action !== 'allow' && tool === 'PowerShell' && tools.includes('Bash'));
  if (rule.tool !== '*' && !covered) return false;
  if (rule.action === 'allow') {
    // "git status*" must not also allow "git status && something-else".
    if (tool === 'Bash' && COMPOUND.test(subject)) return false;
    if (tool === 'PowerShell' && COMPOUND_POWERSHELL.test(subject)) return false;
    return glob(rule.match, false).test(subject);
  }
  const pattern = glob(rule.match, true);
  // Asking and refusing also look inside "cd x && git push".
  const parts = isShell(tool) ? [subject, ...subject.split(/[;&|\n`(){}]+|\$\(/).map((s) => s.trim())] : [subject];
  return parts.some((part) => pattern.test(part));
}

/** The strictest matching rule wins; undefined leaves the decision to Claude's own settings. */
export function evaluate(rules: Rule[], tool: string, input: Record<string, unknown>): Action | undefined {
  const subject = subjectOf(tool, input);
  const found = new Set(rules.filter((r) => matches(r, tool, subject)).map((r) => r.action));
  if (found.has('deny')) return 'deny';
  if (found.has('ask')) return 'ask';
  if (found.has('allow')) return PROTECTED.test(subject) ? 'ask' : 'allow';
  return undefined;
}

function isRule(r: any): r is Rule {
  return ['allow', 'ask', 'deny'].includes(r?.action) && typeof r.tool === 'string' && typeof r.match === 'string';
}

/** Read on every request, so edits apply at once. A broken file falls back to the safe defaults. */
export function loadRules(file: string): Rule[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, JSON.stringify({ rules: DEFAULT_RULES }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    } catch {
      // Someone else just wrote it, or the folder is read-only.
    }
    return DEFAULT_RULES;
  }
  try {
    const rules = JSON.parse(text).rules;
    if (Array.isArray(rules) && rules.every(isRule)) return rules;
  } catch {
    // Reported below.
  }
  console.error(`[rules] ${file} is not valid; using the default rules`);
  return DEFAULT_RULES;
}
