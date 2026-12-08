import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
// @ts-ignore: the page's script is plain JavaScript with no type declarations.
import { MAIN_STEPS, PANEL_STEPS, placeCard, stepsToShow } from '../web/tour.js';

const view = { width: 1000, height: 700 };
const card = { width: 320, height: 160 };

test('every button the tour points at is on the page', () => {
  const page = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  for (const { target } of [...MAIN_STEPS, ...PANEL_STEPS]) {
    for (const selector of target?.split(', ') ?? []) {
      const [, id] = /^#([\w-]+)/.exec(selector)!;
      assert.ok(page.includes(`id="${id}"`), selector);
      const layout = /data-layout="(\w+)"/.exec(selector);
      if (layout) assert.ok(page.includes(layout[0]), selector);
    }
  }
});

test('a button that is not there is left out of the tour', () => {
  const steps = stepsToShow(MAIN_STEPS, (target: string) => target !== '#phone');
  assert.equal(steps.length, MAIN_STEPS.length - 1);
  assert.equal(stepsToShow(MAIN_STEPS, () => false).every((s: any) => !s.target), true, 'words with no button stay');
});

test('the card sits by its button and stays on the screen', () => {
  const at = (left: number, top: number) => placeCard({ left, top, right: left + 100, bottom: top + 30 }, card, view);
  assert.deepEqual(at(400, 10), { left: 290, top: 52 }, 'under it, centred');
  assert.deepEqual(at(890, 10), { left: 668, top: 52 }, 'not past the right edge');
  assert.deepEqual(at(0, 650), { left: 12, top: 478 }, 'above it when there is no room below');
  assert.deepEqual(placeCard({ left: 0, top: 0, right: 1000, bottom: 700 }, card, view), { left: 340, top: 528 }, 'a tall panel: at the bottom');
  assert.deepEqual(placeCard(null, card, view), { left: 340, top: 270 });
});
