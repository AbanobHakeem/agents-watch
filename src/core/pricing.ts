// What a Claude message would cost at API prices, in US dollars. Checked December 2026 against
// Anthropic's published prices. On a subscription you do not pay this: it is a way to compare work.
// Other vendors' and local models are left unpriced rather than guessed.

import type { TokenTotals } from './types.ts';

/** USD per million tokens. */
interface Price {
  input: number;
  output: number;
  cacheRead: number;
}

const price = (input: number, output: number, cacheRead = input / 10): Price => ({ input, output, cacheRead });

const PRICES: Record<string, Price> = {
  'claude-fable-5-2': price(8, 40, 0.2),
  'claude-fable-5-1': price(10, 50, 0.25),
  'claude-fable-5': price(10, 50),
  'claude-opus-5-5': price(4, 20, 0.2),
  'claude-opus-5': price(5, 25),
  'claude-opus-4-8': price(5, 25),
  'claude-opus-4-7': price(5, 25),
  'claude-opus-4-6': price(5, 25),
  'claude-sonnet-5-5': price(2, 10, 0.1),
  'claude-sonnet-5': price(2, 10),
  'claude-sonnet-4-6': price(3, 15),
  'claude-haiku-5-5': price(0.1, 0.5),
  'claude-haiku-4-5': price(1, 5),
};

/** Above this prompt size, this model costs five times as much. */
const LONG_PROMPT = { model: 'claude-haiku-5-5', tokens: 100_000, factor: 5 };

export interface Usage extends TokenTotals {
  /** The part of cacheWrite kept for an hour, which costs more than the five-minute kind. */
  write1h?: number;
  /** Fast mode costs twice as much. */
  fast?: boolean;
}

export function costOf(model: string | undefined, u: Usage): number | undefined {
  const id = model?.replace(/\[.*\]$/, '').replace(/-\d{8}$/, '');
  const p = id ? PRICES[id] : undefined;
  if (!p) return undefined;
  const write1h = Math.min(u.write1h ?? 0, u.cacheWrite);
  let usd =
    (u.input * p.input +
      u.output * p.output +
      u.cacheRead * p.cacheRead +
      (u.cacheWrite - write1h) * p.input * 1.25 +
      write1h * p.input * 2) /
    1_000_000;
  if (id === LONG_PROMPT.model && u.input + u.cacheRead + u.cacheWrite > LONG_PROMPT.tokens) usd *= LONG_PROMPT.factor;
  return u.fast ? usd * 2 : usd;
}
