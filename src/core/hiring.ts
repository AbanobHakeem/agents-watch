// Managers hiring (docs/COMPANY_PLAN.md, "Guardrails"). Off for every role until you switch it on in
// the Chart view. The new agent starts in the manager's own folder, in a role that reports to it.

import fs from 'node:fs';
import type { Approvals } from './approvals.ts';
import type { Bus } from './bus.ts';
import { ChartError, cleanTitle, roleNode, type Company } from './company.ts';
import type { CallResult } from './company-calls.ts';
import type { Store } from './store.ts';

export const HIRE_KINDS = ['claude', 'codex', 'local'] as const;
export type HireKind = (typeof HIRE_KINDS)[number];

/** Agents one manager's hires may be running at once, and hires by anyone within an hour. */
const MAX_RUNNING = 3;
const MAX_PER_HOUR = 6;
/** How long a hired role counts as being filled while its agent starts. */
const STARTING_MS = 2 * 60_000;
const NAMES: Record<HireKind, string> = { claude: 'Claude Code', codex: 'Codex', local: 'local-model' };

export interface Started {
  /** Is the agent it started still running? */
  running: () => boolean;
}

export interface HiringOptions {
  company: Company;
  store: Store;
  bus?: Bus;
  approvals?: Approvals;
  /** Start an agent into a role. Rejects with a reason fit to show. */
  start: (kind: HireKind, cwd: string, title: string, model?: string) => Promise<Started>;
  now?: () => number;
}

export class Hiring {
  private options: HiringOptions;
  private hires: Array<{ manager: string; title: string; at: number; started?: Started }> = [];

  constructor(options: HiringOptions) {
    this.options = options;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  async hire(callerId: string, args: Record<string, unknown>): Promise<CallResult> {
    try {
      const request = this.check(callerId, args);
      if (!this.options.bus?.inColleagueTurn(callerId)) return { text: await this.go(callerId, request) };
      if (!this.options.approvals) throw new ChartError('only your user can approve that, and cannot from here');
      this.options.approvals.add(
        {
          agentId: callerId,
          company: true,
          summary: `hire a ${NAMES[request.kind]} agent as ${request.title}`,
          detail: `It asked while acting on a colleague's message.\n\n${request.charter ?? 'No description given.'}`,
          canApprove: true,
          canDeny: true,
        },
        (decision) => {
          if (decision !== 'allow') return;
          // Checked again: things may have changed while it waited for you. If it cannot be done
          // now, the agent is told so the next time it tries.
          const late = async () => this.go(callerId, this.check(callerId, args));
          void late().catch((err) => console.log(`Could not hire ${request.title}: ${(err as Error).message}`));
        },
      );
      return { text: "Not hired yet. You are acting on a colleague's message, so your user has been asked to approve it on the AgentWatch page." };
    } catch (err) {
      if (err instanceof ChartError) return { isError: true, text: err.message };
      return { isError: true, text: `Could not hire: ${(err as Error).message}` };
    }
  }

  private check(callerId: string, args: Record<string, unknown>) {
    const { company, store, bus } = this.options;
    const mine = company.roleOf(callerId);
    if (!mine?.mayHire) {
      throw new ChartError('your user has not allowed you to hire. They can switch it on for your role in the Chart view.');
    }
    if (bus?.paused) throw new ChartError('your user has paused the company');
    const text = (key: string) => (typeof args[key] === 'string' ? (args[key] as string).trim() : '');
    const title = cleanTitle(text('role'));
    if (!title) throw new ChartError('say which role to hire for');
    const kind = text('with') as HireKind;
    if (!HIRE_KINDS.includes(kind)) throw new ChartError(`"with" must be one of: ${HIRE_KINDS.join(', ')}`);

    const existing = company.roleByTitle(title);
    if (existing && company.heldNow(existing)) throw new ChartError(`${existing.title} is already filled`);
    if (existing && company.managerOf(roleNode(existing.id)) !== roleNode(mine.id)) {
      throw new ChartError(`there is a role ${existing.title} that does not report to you. Pick another title, or ask your user.`);
    }
    const now = this.now();
    this.hires = this.hires.filter((h) => now - h.at < 60 * 60_000 || h.started?.running());
    if (this.hires.some((h) => h.title.toLowerCase() === title.toLowerCase() && now - h.at < STARTING_MS && h.started?.running() !== false)) {
      throw new ChartError(`${title} is already being hired`);
    }
    if (this.hires.filter((h) => h.manager === mine.id && h.started?.running() !== false).length >= MAX_RUNNING) {
      throw new ChartError(`${MAX_RUNNING} agents you hired are still running. Ask your user to stop one first.`);
    }
    if (this.hires.filter((h) => now - h.at < 60 * 60_000).length >= MAX_PER_HOUR) {
      throw new ChartError(`${MAX_PER_HOUR} agents have been hired within the hour. Wait, or ask your user.`);
    }
    // Only where the manager itself works: hiring must not reach into another project.
    const cwd = store.get(callerId)?.cwd;
    if (!cwd || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new ChartError('your project folder is not known, so nobody can be started in it');
    }
    return { mine, title, kind, cwd, charter: text('charter') || undefined, model: text('model') || undefined };
  }

  private async go(callerId: string, { mine, title, kind, cwd, charter, model }: ReturnType<Hiring['check']>): Promise<string> {
    const { company } = this.options;
    const hire: (typeof this.hires)[number] = { manager: mine.id, title, at: this.now() };
    this.hires.push(hire);
    const existing = company.roleByTitle(title);
    // The description is the manager's, not yours, and says so to whoever reads it.
    const role = existing ?? company.createRole(title, charter && `Written by the ${mine.title}, who hired for this role: ${charter}`);
    if (!existing) company.setManager(roleNode(role.id), roleNode(mine.id));
    try {
      hire.started = await this.options.start(kind, cwd, role.title, model);
    } catch (err) {
      this.hires = this.hires.filter((h) => h !== hire);
      if (!existing) company.deleteRole(role.id);
      throw err;
    }
    return `Hired: a ${NAMES[kind]} agent is starting as ${role.title}, in your folder, reporting to you. Send it work with tell or ask; it gets it once it has started. Your user may have to answer a question from it first.`;
  }
}
