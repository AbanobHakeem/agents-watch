// Small text helpers shared by the adapters.

const MAX_SUMMARY = 160;

export function oneLine(text: string, max = MAX_SUMMARY): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

export function baseName(p: unknown): string {
  return typeof p === 'string' ? (p.split(/[\\/]/).at(-1) ?? p) : '';
}
