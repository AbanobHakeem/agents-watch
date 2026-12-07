// Small text helpers shared by the adapters.

const MAX_SUMMARY = 160;

export function oneLine(text: string, max = MAX_SUMMARY): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

const MAX_REPLY = 4000;

/** A reply as a summary, plus the whole of it when the summary is shorter. */
export function reply(text: string): { kind: 'assistant'; summary: string; text?: string } {
  const summary = oneLine(text);
  const whole = text.trim().slice(0, MAX_REPLY);
  return summary.endsWith('…') ? { kind: 'assistant', summary, text: whole } : { kind: 'assistant', summary };
}

export function baseName(p: unknown): string {
  return typeof p === 'string' ? (p.split(/[\\/]/).at(-1) ?? p) : '';
}
