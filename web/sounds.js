// Game-style sound effects for the office, made on the spot with Web Audio: no sound files.
// Browsers only allow sound after you have clicked or typed on the page, so the first ones
// after opening it may be silent.

const KEY = 'aw-sounds';
const MIN_GAP_MS = 120; // the same sound twice in a burst plays once
const VOLUME = 0.16;

let audio;
let master;
const lastPlayed = new Map();

export function soundsOn() {
  return localStorage.getItem(KEY) !== 'off';
}

export function setSoundsOn(on) {
  localStorage.setItem(KEY, on ? 'on' : 'off');
}

function context() {
  if (!audio) {
    const Context = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!Context) return undefined;
    audio = new Context();
    master = audio.createGain();
    master.gain.value = VOLUME;
    master.connect(audio.destination);
  }
  if (audio.state === 'suspended') void audio.resume();
  return audio;
}

/** Call from a click or key press, so later sounds are allowed. */
export function unlockSounds() {
  if (soundsOn()) context();
}

/** One note: a frequency (optionally sliding to another), starting `at` seconds from now. */
function note(ctx, { freq, to, at = 0, length = 0.12, wave = 'sine', level = 1 }) {
  const start = ctx.currentTime + at;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = wave;
  osc.frequency.setValueAtTime(freq, start);
  if (to) osc.frequency.exponentialRampToValueAtTime(to, start + length);
  // A quick attack and a smooth fade, so notes do not click.
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(level, start + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + length);
  osc.connect(gain).connect(master);
  osc.start(start);
  osc.stop(start + length + 0.02);
}

/** The sounds, each a few notes. */
export const SOUNDS = {
  // A reply arrived: a bright little pop.
  reply: [{ freq: 620, to: 940, length: 0.09, wave: 'triangle' }, { freq: 1240, at: 0.07, length: 0.08, level: 0.5 }],
  // Someone needs you: a two-note call, twice.
  ask: [
    { freq: 740, length: 0.11, wave: 'triangle' },
    { freq: 988, at: 0.12, length: 0.16, wave: 'triangle' },
    { freq: 740, at: 0.36, length: 0.11, wave: 'triangle', level: 0.7 },
    { freq: 988, at: 0.48, length: 0.2, wave: 'triangle', level: 0.7 },
  ],
  // Finished its turn: a rising chord, like completing a level.
  turn: [
    { freq: 523, length: 0.14 },
    { freq: 659, at: 0.08, length: 0.14 },
    { freq: 784, at: 0.16, length: 0.14 },
    { freq: 1047, at: 0.24, length: 0.3, level: 0.8 },
  ],
  // Something went wrong: a low buzz going down.
  error: [{ freq: 240, to: 110, length: 0.28, wave: 'sawtooth', level: 0.45 }, { freq: 180, to: 90, at: 0.05, length: 0.26, wave: 'square', level: 0.2 }],
  // A new agent walks in: a quick rising sweep.
  arrive: [{ freq: 320, to: 880, length: 0.18, wave: 'triangle' }, { freq: 1320, at: 0.16, length: 0.1, level: 0.5 }],
  // An agent leaves or is removed: a falling sweep.
  leave: [{ freq: 820, to: 240, length: 0.24, wave: 'triangle', level: 0.8 }],
  // Picking an agent: a soft tick.
  select: [{ freq: 1500, length: 0.035, wave: 'square', level: 0.25 }],
  // Starts working: a short double blip.
  work: [{ freq: 880, length: 0.05, wave: 'square', level: 0.3 }, { freq: 1175, at: 0.06, length: 0.05, wave: 'square', level: 0.3 }],
};

export function play(name) {
  if (!soundsOn() || !SOUNDS[name]) return;
  const now = Date.now();
  if (now - (lastPlayed.get(name) ?? 0) < MIN_GAP_MS) return;
  lastPlayed.set(name, now);
  const ctx = context();
  if (!ctx || ctx.state !== 'running') return;
  for (const n of SOUNDS[name]) note(ctx, n);
}

/**
 * Which sound a change of state calls for. `before` is undefined for an agent that just appeared.
 * Questions matter most, so they win over everything else.
 */
export function soundForChange(before, after) {
  if (before === after) return undefined;
  if (before === undefined) return after === 'done' ? undefined : 'arrive';
  if (after === 'asking') return 'ask';
  if (after === 'turn') return 'turn';
  if (after === 'working' && before !== 'working') return 'work';
  return undefined;
}
