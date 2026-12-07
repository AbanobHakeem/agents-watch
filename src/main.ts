import { ClaudeAdapter } from './adapters/claude.ts';
import { CodexAdapter } from './adapters/codex.ts';
import { linkByProcessTree } from './core/hierarchy.ts';
import { Store } from './core/store.ts';
import { agentPaths } from './platform/paths.ts';
import { ProcessScanner } from './platform/processes.ts';
import { startServer } from './server.ts';

const store = new Store();
const paths = agentPaths();
const scanner = new ProcessScanner();
const claude = new ClaudeAdapter(store, scanner, paths.claude);
const codex = new CodexAdapter(store, scanner, paths.codex);

scanner.on('scan', () => linkByProcessTree(store, scanner));
scanner.start();
claude.start();
codex.start();

const port = Number(process.env.AW_PORT ?? 7317);
const server = await startServer({ store, port });

console.log(`AgentWatch is running. Open this link (it contains your access token):\n\n  ${server.url}#token=${server.token}\n`);

const shutdown = async () => {
  scanner.stop();
  await claude.stop();
  await codex.stop();
  await server.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
