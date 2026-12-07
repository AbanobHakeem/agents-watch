// Recognise Codex's approval question on its screen. The wording changes between versions:
// when something is not recognised, nothing is offered and you answer in the terminal.

export interface CodexPrompt {
  question: string;
  detail: string;
  /** Only when the screen itself shows the key that would be pressed. */
  canApprove: boolean;
  canDeny: boolean;
}

const QUESTION = /Would you like to (run the following command|make the following edits|grant these permissions)\?/;

export function findCodexPrompt(screen: string[]): CodexPrompt | undefined {
  // The newest question is the live one.
  let start = -1;
  for (let i = screen.length - 1; i >= 0 && start === -1; i--) if (QUESTION.test(screen[i]!)) start = i;
  if (start === -1) return undefined;
  const block = screen.slice(start);
  const noAt = block.findIndex((l) => /No, and tell Codex/.test(l));
  if (noAt === -1) return undefined;
  const yesAt = block.findIndex((l) => /^\W*(\d\.\s*)?Yes\b/.test(l.trim()));
  const options = block.slice(yesAt === -1 ? noAt : yesAt);
  const question = block[0]!.match(QUESTION)![0];
  return {
    question,
    detail: block.slice(1, yesAt === -1 ? noAt : yesAt).join('\n').trim(),
    // Granting permissions has more choices than yes or no: leave that one to the terminal.
    canApprove: !/grant/.test(question) && options.some((l) => /Yes\b.*\(y\)/.test(l)),
    canDeny: options.some((l) => /No, and tell Codex.*\(esc\)/.test(l)),
  };
}
