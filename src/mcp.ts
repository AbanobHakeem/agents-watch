// `aw mcp`: AgentWatch's MCP server, which agents start for themselves (stdio).
// It lists the company tools and passes each call to the running service, which works out who is
// calling from this program's parent process (the agent that started it) or, for Codex, from the
// thread id Codex puts on every call.
//
// stdout carries the protocol and nothing else. Anything to say goes to stderr.

import http from 'node:http';
import { COMPANY_INSTRUCTIONS, COMPANY_TOOLS } from './core/company-tools.ts';
import { readServiceFile } from './platform/runtime.ts';

const PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
/** Longer than the longest a question waits for its answer. */
const CALL_TIMEOUT_MS = 90_000;
/** An agent waits for this as it starts, so it must be quick or not at all. */
const BRIEFING_TIMEOUT_MS = 1_500;

type Id = string | number;
interface Message {
  jsonrpc?: string;
  id?: Id;
  method?: string;
  params?: any;
}

function write(message: object): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

const toolText = (text: string, isError = false) => ({ content: [{ type: 'text', text }], ...(isError && { isError }) });

/** The company's notes about where this agent is starting, or nothing if AgentWatch cannot say quickly. */
function startingNotes(): Promise<string> {
  const service = readServiceFile();
  if (!service || new URL(service.url).hostname !== '127.0.0.1') return Promise.resolve('');
  return new Promise((resolve) => {
    const req = http.request(
      new URL('/api/company/briefing', service.url),
      {
        method: 'POST',
        timeout: BRIEFING_TIMEOUT_MS,
        headers: { Authorization: `Bearer ${service.adminToken}`, 'Content-Type': 'application/json' },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          try {
            const notes = res.statusCode === 200 ? JSON.parse(text).text : '';
            resolve(typeof notes === 'string' ? notes : '');
          } catch {
            resolve('');
          }
        });
        res.on('error', () => resolve(''));
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(''));
    req.on('close', () => resolve(''));
    req.end(JSON.stringify({ cwd: process.cwd() }));
  });
}

/** Asks the service. Read afresh each time, so a restarted AgentWatch is found again. */
function callService(name: string, args: unknown, thread?: unknown): Promise<{ text: string; isError?: boolean }> {
  const service = readServiceFile();
  const notRunning = { text: 'AgentWatch is not running, so the company tools are unavailable. Your user can start it with: aw start', isError: true };
  if (!service || new URL(service.url).hostname !== '127.0.0.1') return Promise.resolve(notRunning);
  const body = JSON.stringify({ pid: process.ppid, ...(typeof thread === 'string' && { thread }), name, arguments: args ?? {} });
  return new Promise((resolve) => {
    const req = http.request(
      new URL('/api/company/call', service.url),
      {
        method: 'POST',
        timeout: CALL_TIMEOUT_MS,
        headers: { Authorization: `Bearer ${service.adminToken}`, 'Content-Type': 'application/json' },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          try {
            const data = JSON.parse(text);
            if (res.statusCode === 200 && typeof data.text === 'string') return resolve({ text: data.text, isError: !!data.isError });
            resolve({ text: `AgentWatch said: ${data.error ?? `HTTP ${res.statusCode}`}`, isError: true });
          } catch {
            resolve({ text: 'AgentWatch gave an answer that could not be read.', isError: true });
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(notRunning));
    req.end(body);
  });
}

async function handle(message: Message): Promise<void> {
  const { id, method, params } = message;
  if (id === undefined || id === null) return; // a notification: nothing to answer
  switch (method) {
    case 'initialize': {
      const asked = params?.protocolVersion;
      const notes = await startingNotes();
      return write({
        id,
        result: {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS.at(-1),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'agentwatch', title: 'AgentWatch company', version: '0.1.0' },
          instructions: notes ? `${COMPANY_INSTRUCTIONS}\n\n${notes}` : COMPANY_INSTRUCTIONS,
        },
      });
    }
    case 'ping':
      return write({ id, result: {} });
    case 'tools/list':
      return write({ id, result: { tools: COMPANY_TOOLS } });
    case 'tools/call': {
      const name = String(params?.name ?? '');
      if (!COMPANY_TOOLS.some((t) => t.name === name)) {
        return write({ id, error: { code: -32602, message: `unknown tool: ${name}` } });
      }
      const answer = await callService(name, params?.arguments, params?._meta?.threadId);
      return write({ id, result: toolText(answer.text, answer.isError) });
    }
    default:
      return write({ id, error: { code: -32601, message: `method not found: ${method}` } });
  }
}

let pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  pending += chunk;
  for (let at = pending.indexOf('\n'); at !== -1; at = pending.indexOf('\n')) {
    const line = pending.slice(0, at).trim();
    pending = pending.slice(at + 1);
    if (!line) continue;
    let message: Message;
    try {
      message = JSON.parse(line);
    } catch {
      write({ id: null, error: { code: -32700, message: 'parse error' } });
      continue;
    }
    handle(message).catch((err) => {
      console.error('[aw mcp]', err);
      if (message.id !== undefined) write({ id: message.id, error: { code: -32603, message: 'internal error' } });
    });
  }
});
process.stdin.on('end', () => process.exit(0));
