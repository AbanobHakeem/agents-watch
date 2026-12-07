import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  claudeStatus,
  describeToolCall,
  parseSessionFile,
  parseTranscriptLine,
} from '../src/adapters/claude-parse.ts';

const line = (o: unknown) => JSON.stringify(o);

test('session file: valid, invalid and broken', () => {
  assert.equal(parseSessionFile(line({ pid: 1, sessionId: 'a', status: 'idle' }))?.sessionId, 'a');
  assert.equal(parseSessionFile(line({ sessionId: 'a' })), undefined);
  assert.equal(parseSessionFile('{"pid": 1, "sess'), undefined);
});

test('assistant line: model, usage, tool call', () => {
  const p = parseTranscriptLine(
    line({
      type: 'assistant',
      timestamp: '2026-12-07T10:00:00.000Z',
      message: {
        id: 'msg_1',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 },
        content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test\n  --watch' } }],
      },
    }),
  );
  assert.ok(p);
  assert.equal(p.model, 'claude-opus-5-5');
  assert.equal(p.messageId, 'msg_1');
  assert.deepEqual(p.usage, { input: 2, output: 10, cacheRead: 100, cacheWrite: 5 });
  assert.deepEqual(p.events, [{ kind: 'tool_call', summary: 'Bash: npm test --watch' }]);
  assert.equal(p.time, '2026-12-07T10:00:00.000Z');
});

test('user line: text and tool results; meta lines skipped', () => {
  const p = parseTranscriptLine(
    line({
      type: 'user',
      message: {
        content: [
          { type: 'text', text: 'fix the bug' },
          { type: 'tool_result', is_error: true },
          { type: 'tool_result' },
        ],
      },
    }),
  );
  assert.deepEqual(p?.events.map((e) => e.kind), ['user', 'error', 'tool_result']);
  assert.deepEqual(parseTranscriptLine(line({ type: 'user', isMeta: true, message: { content: 'x' } }))?.events, []);
});

test('title line, unknown line types and garbage', () => {
  assert.equal(parseTranscriptLine(line({ type: 'ai-title', aiTitle: 'Fix rounding' }))?.title, 'Fix rounding');
  assert.deepEqual(parseTranscriptLine(line({ type: 'something-new' }))?.events, []);
  assert.equal(parseTranscriptLine('not json'), undefined);
});

test('tool descriptions', () => {
  assert.equal(describeToolCall('Edit', { file_path: '/a/b/User.php' }), 'Edit User.php');
  assert.equal(describeToolCall('Read', { file_path: 'C:\\a\\User.php' }), 'Read User.php');
  assert.equal(describeToolCall('Grep', { pattern: 'invoice' }), 'Grep invoice');
  assert.equal(describeToolCall('mcp__x__y'), 'mcp__x__y');
  assert.ok(describeToolCall('Bash', { command: 'x'.repeat(500) }).length <= 160);
});

test('status from liveness and session state', () => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  assert.equal(claudeStatus({ alive: false, sessionStatus: 'busy' }), 'finished');
  assert.equal(claudeStatus({ alive: true, sessionStatus: 'busy' }), 'running');
  assert.equal(claudeStatus({ alive: true, sessionStatus: 'idle', lastEventAt: '2026-12-07T11:58:00Z', now }), 'waiting');
  assert.equal(claudeStatus({ alive: true, sessionStatus: 'idle', lastEventAt: '2026-12-07T11:00:00Z', now }), 'idle');
  assert.equal(claudeStatus({ alive: true, sessionStatus: 'new-thing' }), 'unknown');
});
