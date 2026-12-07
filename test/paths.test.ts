import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentPaths, projectName } from '../src/platform/paths.ts';

test('linux and macOS use dot-folders in the home directory', () => {
  for (const platform of ['linux', 'darwin'] as const) {
    const p = agentPaths({ platform, home: '/home/me', env: {} });
    assert.equal(p.claude.sessions, '/home/me/.claude/sessions');
    assert.equal(p.claude.projects, '/home/me/.claude/projects');
    assert.equal(p.codex.sessions, '/home/me/.codex/sessions');
  }
});

test('windows uses the same folders under the user profile, with backslashes', () => {
  const p = agentPaths({ platform: 'win32', home: 'C:\\Users\\me', env: {} });
  assert.equal(p.claude.sessions, 'C:\\Users\\me\\.claude\\sessions');
  assert.equal(p.codex.sessions, 'C:\\Users\\me\\.codex\\sessions');
});

test('environment overrides are respected', () => {
  const p = agentPaths({
    platform: 'linux',
    home: '/home/me',
    env: { CLAUDE_CONFIG_DIR: '/opt/claude', CODEX_HOME: '/opt/codex' },
  });
  assert.equal(p.claude.sessions, '/opt/claude/sessions');
  assert.equal(p.codex.sessions, '/opt/codex/sessions');
});

test('project name works for both path styles', () => {
  assert.equal(projectName('/var/www/html/shop-api'), 'shop-api');
  assert.equal(projectName('/var/www/html/shop-api/'), 'shop-api');
  assert.equal(projectName('C:\\work\\shop-api'), 'shop-api');
});
