import path from 'node:path';
import { AntigravityAdapter } from './adapters/antigravity.ts';
import { ClaudeAdapter } from './adapters/claude.ts';
import { CodexAdapter } from './adapters/codex.ts';
import { LocalProxy } from './adapters/local.ts';
import { Approvals } from './core/approvals.ts';
import { Company } from './core/company.ts';
import { identifyCaller, label, underAntigravity } from './core/company-calls.ts';
import { Bus } from './core/bus.ts';
import { localBrief, notesFor } from './core/briefing.ts';
import { companyCall } from './core/company-service.ts';
import { LocalAgents } from './core/runner.ts';
import { Digests } from './core/digests.ts';
import { Hiring } from './core/hiring.ts';
import { HIRE_PROMPT } from './core/notices.ts';
import { summarizer } from './platform/summarize.ts';
import { Memory } from './core/memory.ts';
import { linkByProcessTree } from './core/hierarchy.ts';
import { withdrawAnswered } from './core/hook-handler.ts';
import { loadRules } from './core/rules.ts';
import { Store } from './core/store.ts';
import { Tasks } from './core/tasks.ts';
import { Terminals } from './core/terminals.ts';
import type { Agent } from './core/types.ts';
import { antigravityStatus } from './platform/antigravity-config.ts';
import { hooksInstalled } from './platform/claude-hooks.ts';
import { codexQueue } from './platform/codex-queue.ts';
import { companyArgs } from './platform/company-mcp.ts';
import { agentPaths } from './platform/paths.ts';
import { ProcessScanner, agentSourceOf, staysOpen } from './platform/processes.ts';
import { removeServiceFile, serviceFilePath, writeServiceFile } from './platform/runtime.ts';
import { openWindow } from './platform/window.ts';
import { Remembered } from './core/remembered.ts';
import { startServer, type PhoneOptions, resumeCommand } from './server.ts';
import { attention } from './core/attention.ts';
import { PhoneAccess } from './platform/phone-access.ts';
import { pushRelay } from './platform/push.ts';

const store = new Store();
const paths = agentPaths();
const scanner = new ProcessScanner();
const dataDir = path.dirname(serviceFilePath());
/** Where the work log's own Claude runs, so it is not listed as an agent. */
const digestDir = path.join(dataDir, 'digest');
const claude = new ClaudeAdapter(store, scanner, paths.claude, [digestDir]);
const codex = new CodexAdapter(store, scanner, paths.codex);
const antigravity = new AntigravityAdapter(store, scanner, paths.antigravity);

const approvals = new Approvals();
// Made before the adapters start, so it sees every agent.
const tasks = new Tasks(store, path.join(dataDir, 'tasks.json'));
const remembered = new Remembered(store, path.join(dataDir, 'agents.json'));
const terminals = new Terminals(store, undefined, approvals);
const company = new Company(store, path.join(dataDir, 'company.json'));
terminals.companyArgs = (command) => companyArgs(command, dataDir);
/** The company tools find their caller from the process that started `aw mcp`, or its Codex thread. */
const identify = async (pid: number, thread?: string, call?: { name: string; args: unknown }) => {
  let caller = identifyCaller(pid, scanner, store, terminals.list(), thread);
  // Antigravity's conversations share a process, so its calls are traced through their transcripts.
  if (!caller && !thread && call && underAntigravity(pid, scanner, agentSourceOf)) caller = await antigravity.callerOf(call.name, call.args);
  // A hired agent asks who it is at once: give it its role before answering.
  if (caller) terminals.adopt(scanner);
  return caller;
};
/** Without SQLite the rest still works, only with nothing shared. */
let memory: Memory | undefined;
try {
  memory = new Memory(path.join(dataDir, 'company.db'));
} catch (err) {
  console.log(`Shared memory is off: ${(err as Error).message}\n`);
}
/** Reopens a finished session in a terminal of ours, for a role you allowed to be woken. */
function resume(agentId: string): boolean {
  const agent = store.get(agentId);
  const how = agent && resumeCommand(agent);
  if (!agent?.cwd || !how || (agent.terminalId && !agent.terminalExited)) return false;
  try {
    terminals.start({ ...how, cwd: agent.cwd, agentId, company: true, cols: 100, rows: 30 });
  } catch (err) {
    console.log(`Could not reopen ${agentId}: ${(err as Error).message}`);
  }
  return true;
}
let hookSeen = { at: 0, installed: false };
/** Looked at now and then, so installing it takes effect without a restart. */
function antigravityHook(): boolean {
  if (Date.now() - hookSeen.at > 10_000) hookSeen = { at: Date.now(), installed: antigravityStatus().hook };
  return hookSeen.installed;
}
const bus = new Bus(store, company, {
  resume,
  context: (message, reader) => (memory ? notesFor(memory, message, store.get(reader)) : ''),
  file: path.join(dataDir, 'threads.json'),
  approvals,
  label: (node) => label(node, store, company),
  queue: codexQueue(paths.codex.root),
  hosts: (agentId) => runner.has(agentId),
  antigravityHook,
  typist: (agentId) => (runner.has(agentId) ? runner.typist(agentId) : terminals.typist(agentId, approvals)),
});
withdrawAnswered(store, approvals);
const rulesFile = path.join(dataDir, 'rules.json');
const rules = () => loadRules(rulesFile);

/** Ollama's default. Agents of your own can reach it through the proxy below. */
const modelUrl = process.env.AW_MODEL_URL ?? 'http://127.0.0.1:11434';
const runner = new LocalAgents({
  url: modelUrl,
  store,
  approvals,
  rules,
  file: path.join(dataDir, 'local-agents.json'),
  forbidden: [dataDir],
  context: Number(process.env.AW_OLLAMA_CTX) || undefined,
  call: (name, args, agentId, gone) => companyCall(name, args, agentId, { store, company, bus, memory, approvals, hiring }, gone),
  brief: (agentId) => localBrief(agentId, store, company, memory),
  answer: (agentId, thread, text) => {
    try {
      bus.reply(agentId, thread, text);
    } catch (err) {
      console.log(`Could not pass on a local agent's answer: ${(err as Error).message}`);
    }
  },
});
/** Starts what a manager hires: the same ways you would. */
const hiring = new Hiring({
  company,
  store,
  bus,
  approvals,
  start: async (kind, cwd, title, model) => {
    if (kind === 'local') {
      const models = await runner.models();
      const chosen = model ?? models[0];
      if (!chosen || !models.includes(chosen)) throw new Error('no such local model is installed');
      const id = runner.start(chosen, cwd);
      company.takeRole(id, title, undefined, { takeOver: true });
      return { running: () => runner.has(id) };
    }
    const terminal = terminals.start({ command: kind, args: [HIRE_PROMPT], cwd, position: { title }, cols: 100, rows: 30 });
    return { running: () => !terminal.exited };
  },
});
const digests =
  memory &&
  new Digests({
    store,
    memory,
    file: path.join(dataDir, 'digests.json'),
    summarize: summarizer(modelUrl, digestDir),
    who: (agent) => `${company.roleOf(agent.id)?.title ?? agent.name ?? agent.title?.slice(0, 40) ?? 'An agent'}, ${agent.source}`,
  });
bus.start();

scanner.on('scan', () => {
  terminals.adopt(scanner); // first, so our own agents are matched before they are linked
  linkByProcessTree(store, scanner);
});
scanner.start();
claude.start();
codex.start();
antigravity.start();

const port = Number(process.env.AW_PORT ?? 7317);
/** Only a Claude session names its process, and only while that PID still is Claude is it killed. */
function stopExternal(agent: Agent): boolean {
  if (agent.source !== 'claude' || !agent.pid || agent.status === 'finished') return false;
  const proc = scanner.agents.get(agent.pid);
  if (!proc || agentSourceOf(proc) !== 'claude') return false;
  try {
    process.kill(agent.pid);
    return true;
  } catch {
    return false;
  }
}

/** `--phone` or `--phone <address>`, or AW_PHONE: on for this run. The page's switch is remembered instead. */
function phoneRequest(): { on: boolean; address?: string } {
  const at = process.argv.indexOf('--phone');
  const next = at === -1 ? process.env.AW_PHONE : process.argv[at + 1];
  if (at === -1 && !next) return { on: false };
  return { on: true, address: next && next !== '1' && !next.startsWith('-') ? next : undefined };
}

const asked = phoneRequest();
const relay = pushRelay();
const phoneAccess = new PhoneAccess({
  dataDir,
  relay,
  port: Number(process.env.AW_PHONE_PORT ?? 7319),
  count: () => attention(store, approvals).needsYou,
  address: asked.address,
});
// Paired phone apps get a push when an agent needs you.
store.on('agent', () => phoneAccess.changed());
approvals.on('change', () => phoneAccess.changed());

let phone: PhoneOptions | undefined;
try {
  if (asked.on || phoneAccess.remembered) phone = await phoneAccess.enable();
} catch (err) {
  // Remembered but not possible now (no network, port taken): carry on without it.
  if (asked.on) {
    console.error(`Phone access could not start: ${(err as Error).message}`);
    process.exit(1);
  }
  console.error(`Phone access is on but could not start: ${(err as Error).message}`);
  phoneAccess.close();
}

const server = await startServer({ store, port, terminals, stopExternal, approvals, rules, tasks, phone, openWindow, remembered, pushRelay: relay, phoneControl: { enable: (team) => phoneAccess.enable(team), disable: async () => phoneAccess.disable(), suspend: () => phoneAccess.close() }, company, identify, bus, memory, staysOpen, local: runner, hiring, digests });
rules(); // writes the default rules file on first run
writeServiceFile({ url: server.url, adminToken: server.adminToken, pid: process.pid });

// The desktop app opens its window with a one-time link instead, and copies this output to its own log.
if (!process.argv.includes('--desktop')) {
  console.log(`AgentWatch is running. Open this link (it contains your access token):\n\n  ${server.url}#token=${server.token}\n`);
}

// `aw app` starts it this way: straight into its own window.
if (process.argv.includes('--app')) console.log(`Opened a window ${openWindow(server.windowLink())}.\n`);

// The desktop app starts the service as its child and asks for its window over this private pipe:
// it writes "window", and gets back a one-time link, never the token itself.
if (process.argv.includes('--desktop')) {
  console.log(`AW_WINDOW ${server.windowLink()}`);
  console.log(`AW_SERVICE ${JSON.stringify({ url: server.url, adminToken: server.adminToken })}`);
  let pending = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    pending += chunk;
    for (let at = pending.indexOf('\n'); at !== -1; at = pending.indexOf('\n')) {
      const line = pending.slice(0, at).trim();
      pending = pending.slice(at + 1);
      if (line === 'window') console.log(`AW_WINDOW ${server.windowLink()}`);
    }
  });
  // The app going away, however it goes, ends the service and the agents it started.
  process.stdin.on('end', () => void shutdown());
}

if (server.phoneUrl) {
  const away = phone?.tunnel ? ' Away from home, paired phones connect through the relay.' : '';
  console.log(`Phone access: on at ${server.phoneUrl}. Pair a phone with the "Phone" button on the page.${away}\n`);
}

try {
  console.log(
    hooksInstalled()
      ? `Claude approvals: on. Rules: ${rulesFile}\n`
      : 'Claude approvals: off. Turn them on with: aw hooks install\n',
  );
} catch (err) {
  console.log(`Claude approvals: unknown (${(err as Error).message})\n`);
}

// Agents that use a local model point at this proxy instead of the model server.
const local = new LocalProxy(store, modelUrl);
try {
  const address = await local.start(Number(process.env.AW_PROXY_PORT ?? 7318));
  console.log(`Local models: point an agent at ${address} instead of ${modelUrl}\n`);
} catch (err) {
  console.log(`Local-model proxy is off: ${(err as Error).message}\n`);
}

const shutdown = async () => {
  phoneAccess.close();
  scanner.stop();
  bus.stop();
  runner.stopAll();
  digests?.stop();
  terminals.stopAll(); // they live in this process and cannot outlast it
  removeServiceFile();
  tasks.flush();
  approvals.withdrawWhere(() => true); // hand open questions back to Claude
  await new Promise((resolve) => setImmediate(resolve));
  await claude.stop();
  await codex.stop();
  antigravity.stop();
  await local.stop();
  await server.close();
  memory?.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);
