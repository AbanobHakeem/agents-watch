// The one place that knows where each agent tool keeps its files on each system.
// Nothing else in the code may build these paths or check the platform.

import os from 'node:os';
import path from 'node:path';

export type Platform = 'linux' | 'darwin' | 'win32';

export interface AgentPaths {
  claude: { root: string; sessions: string; projects: string; plans: string };
  codex: { root: string; sessions: string; index: string; goals: string };
  antigravity: { brain: string; conversations: string; summaries: string };
  cursor: { root: string };
  /** Platforms on which these locations were checked on a real machine. */
  verifiedOn: Platform[];
}

export interface PathContext {
  platform: NodeJS.Platform;
  home: string;
  env: Record<string, string | undefined>;
}

function currentContext(): PathContext {
  return { platform: process.platform, home: os.homedir(), env: process.env };
}

export function agentPaths(ctx: PathContext = currentContext()): AgentPaths {
  // Use the path rules of the target platform, so tests can check all three anywhere.
  const p = ctx.platform === 'win32' ? path.win32 : path.posix;

  // Claude Code and Codex use a dot-folder in the home directory on all three systems
  // (%USERPROFILE%\.claude on Windows). Both accept an environment override.
  const claudeRoot = ctx.env.CLAUDE_CONFIG_DIR || p.join(ctx.home, '.claude');
  const codexRoot = ctx.env.CODEX_HOME || p.join(ctx.home, '.codex');

  return {
    claude: {
      root: claudeRoot,
      sessions: p.join(claudeRoot, 'sessions'),
      projects: p.join(claudeRoot, 'projects'),
      plans: p.join(claudeRoot, 'plans'),
    },
    codex: {
      root: codexRoot,
      sessions: p.join(codexRoot, 'sessions'),
      index: p.join(codexRoot, 'session_index.jsonl'),
      goals: p.join(codexRoot, 'goals_1.sqlite'),
    },
    // The IDE and the standalone app keep separate folders. Unverified outside Linux.
    antigravity: {
      brain: p.join(ctx.home, '.gemini', 'antigravity-ide', 'brain'),
      conversations: p.join(ctx.home, '.gemini', 'antigravity-ide', 'conversations'),
      summaries: p.join(ctx.home, '.gemini', 'antigravity', 'conversation_summaries.db'),
    },
    cursor: { root: p.join(ctx.home, '.cursor') },
    verifiedOn: ['linux'],
  };
}

/** Short project name for a working directory, on any platform's path style. */
export function projectName(cwd: string): string {
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? cwd;
}
