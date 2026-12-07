import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error plain JavaScript served to the browser
import { SOUNDS, soundForChange } from '../web/sounds.js';

test('each change of state has its own sound, and questions win', () => {
  assert.equal(soundForChange(undefined, 'working'), 'arrive');
  assert.equal(soundForChange(undefined, 'done'), undefined, 'finished agents found on start stay quiet');
  assert.equal(soundForChange('working', 'asking'), 'ask');
  assert.equal(soundForChange('working', 'turn'), 'turn');
  assert.equal(soundForChange('idle', 'working'), 'work');
  assert.equal(soundForChange('working', 'working'), undefined);
  assert.equal(soundForChange('turn', 'idle'), undefined);
});

test('every sound is a few short notes', () => {
  for (const [name, notes] of Object.entries(SOUNDS as Record<string, { freq: number; length?: number; at?: number }[]>)) {
    assert.ok(notes.length > 0 && notes.length <= 4, name);
    for (const n of notes) assert.ok(n.freq > 50 && n.freq < 4000 && (n.at ?? 0) + (n.length ?? 0.12) < 1, name);
  }
});
