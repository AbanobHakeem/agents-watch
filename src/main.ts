import { ClaudeAdapter } from './adapters/claude.ts';
import { CodexAdapter } from './adapters/codex.ts';
import { linkByProcessTree } from './core/hierarchy.ts';
import { Store } from './core/store.ts';
import { Terminals } from './core/terminals.ts';
import type { Agent } from './core/types.ts';
import { agentPaths } from './platform/paths.ts';
import { agentSourceOf, ProcessScanner } from './platform/processes.ts';
import { removeServiceFile, writeServiceFile } from './platform/runtime.ts';
import { startServer } from './server.ts';

const store = new Store();
const paths = agentPaths();
const scanner = new ProcessScanner();
const claude = new ClaudeAdapter(store, scanner, paths.claude);
const codex = new CodexAdapter(store, scanner, paths.codex);

const terminals = new Terminals(store);

scanner.on('scan', () => {
  terminals.adopt(scanner); // first, so our own agents are matched before they are linked
  linkByProcessTree(store, scanner);
});
scanner.start();
claude.start();
codex.start();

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

const server = await startServer({ store, port, terminals, stopExternal });
writeServiceFile({ url: server.url, adminToken: server.adminToken, pid: process.pid });

console.log(`AgentWatch is running. Open this link (it contains your access token):\n\n  ${server.url}#token=${server.token}\n`);

const shutdown = async () => {
  scanner.stop();
  terminals.stopAll(); // they live in this process and cannot outlast it
  removeServiceFile();
  await claude.stop();
  await codex.stop();
  await server.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);
