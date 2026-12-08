// The common shape every adapter produces. See PLAN.md, "The common shape".

import type { Stage } from './roles.ts';

export type Source = 'claude' | 'codex' | 'antigravity' | 'cursor' | 'local' | 'unknown';

export type Status = 'running' | 'waiting' | 'idle' | 'finished' | 'unknown';

export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface Agent {
  id: string;
  source: Source;
  status: Status;
  pid?: number;
  cwd?: string;
  /** Short project name, usually the last folder of cwd. */
  project?: string;
  /** Root folder of the git repository cwd is in, used to group agents. */
  repo?: string;
  /** What kind of subagent this is, e.g. "Explore". */
  role?: string;
  model?: string;
  /** Why this role should not be on this model. */
  tierWarning?: string;
  /** Git branch the agent is working on, when its tool records it. */
  branch?: string;
  /** Where its task stands in the pipeline. */
  stage?: Stage;
  /** Estimated at API prices. `partial` means some of it used a model with no known price. */
  cost?: { usd: number; partial?: boolean; byBranch?: Record<string, number> };
  /** Function such as "support" or "marketing", for agents not grouped by repository. */
  area?: string;
  title?: string;
  /** What you called it. */
  name?: string;
  parentId?: string;
  startedAt?: string;
  lastEventAt?: string;
  /** Summary of the most recent event, for the list view. */
  lastAction?: string;
  tokens: TokenTotals;
  /** Size of the conversation the model saw on its latest turn. */
  contextTokens?: number;
  /** How the agent was started, e.g. "claude-vscode" or "cli". */
  entrypoint?: string;
  /** The goal the tool is pursuing, when it records one (Codex). */
  goal?: string;
  /** A plan can be fetched for this agent. */
  hasPlan?: boolean;
  /** Set when AgentWatch started this agent and owns its terminal. */
  terminalId?: string;
  terminalExited?: boolean;
  /** AgentWatch runs this agent itself, on a local model. */
  hosted?: boolean;
  /** What the agent is asking you, when its tool says so. Messages are held back meanwhile. */
  blocked?: string;
}

export type EventKind =
  | 'user'
  | 'assistant'
  | 'thinking'
  | 'tool_call'
  | 'tool_result'
  | 'finished'
  | 'error';

export interface AgentEvent {
  agentId: string;
  time: string;
  kind: EventKind;
  /** One line, e.g. "Edit app/Models/User.php" or "Bash: php artisan test". */
  summary: string;
  /** A reply in full, when the summary had to cut it, so it can be read aloud. */
  text?: string;
  /** A `user` line a person typed, as the tool records it, not one the tool added itself. */
  human?: boolean;
}

export function emptyTokens(): TokenTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}
