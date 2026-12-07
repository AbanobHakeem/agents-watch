import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-ignore: the page's script is plain JavaScript with no type declarations.
import { buildTree } from '../web/tree.js';

const a = (id: string, status: string, extra: object = {}) => ({ id, status, repo: '/w/shop', ...extra });
const shape = (groups: any[]) => groups.map((g) => [g.name, g.count, g.rows.map((r: any) => `${r.depth}:${r.agent.id}`)]);

test('nests children, keeps them with their parent, and floats what needs you', () => {
  const agents = [
    a('quiet', 'idle', { repo: '/w/site' }),
    a('busy', 'running'),
    a('main', 'idle'),
    a('child', 'idle', { parentId: 'main', repo: '/w/other' }),
    a('grandchild', 'waiting', { parentId: 'child' }),
    a('orphan', 'finished', { parentId: 'gone', repo: '/w/site' }),
  ];
  assert.deepEqual(shape(buildTree(agents)), [
    ['shop/', 4, ['0:main', '1:child', '2:grandchild', '0:busy']],
    ['site/', 2, ['0:quiet', '0:orphan']],
  ]);
});

test('collapsing hides descendants but still counts them; loops lose nobody', () => {
  const agents = [a('main', 'idle'), a('child', 'idle', { parentId: 'main' })];
  assert.deepEqual(shape(buildTree(agents, new Set(['main']))), [['shop/', 2, ['0:main']]]);
  const loop = [a('x', 'idle', { parentId: 'y' }), a('y', 'idle', { parentId: 'x' })];
  assert.equal(buildTree(loop)[0].count, 2);
});

test('groups by task when asked, and a function replaces the repository', () => {
  const agents = [
    a('one', 'running', { branch: 'fix-login' }),
    a('two', 'idle', { branch: 'export' }),
    a('help', 'idle', { area: 'support' }),
  ];
  assert.deepEqual(shape(buildTree(agents, new Set(), 'task')), [
    ['shop/ fix-login', 1, ['0:one']],
    ['shop/ export', 1, ['0:two']],
    ['support', 1, ['0:help']],
  ]);
  assert.deepEqual(shape(buildTree(agents)).map((g) => g[0]), ['shop/', 'support']);
});
