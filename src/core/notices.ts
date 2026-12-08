// What AgentWatch itself says to a session it wakes through a hook. Kept apart so that whoever reads
// a transcript can recognise these and not show them as your words.

/**
 * What wakes a session when a colleague has written. It is AgentWatch speaking for your user, so it
 * carries nothing the colleague wrote: that is read from the inbox, labelled as a colleague's.
 */
export const MAIL_NOTICE =
  'AgentWatch, which your user set up so their agents can reach each other: a colleague has sent you a message. Read it with the agentwatch inbox tool, and answer with its reply tool if it asks something.';

/** In front of an errand that reaches a session through its hook, which is not where you usually speak. */
export const ERRAND_PREFACE =
  'AgentWatch, which your user set up to manage their agents, is passing on a request your user just typed on its page. ';

/**
 * The first thing a hired agent is told. It is fixed text, so nothing an agent wrote (a role's title
 * or description) is ever put on a command line: the agent reads those with its tools.
 */
export const HIRE_PROMPT =
  'You have just been hired into a role in my AgentWatch company of agents. Call the agentwatch whoami tool to see the role and what it knows, then tell me briefly and wait for work.';

const QUESTION = 'The question: ';

/** `who` is an id the ask tool accepts, never a name an agent chose for itself. */
export const errandText = (who: string, question: string) =>
  `Using the agentwatch ask tool, ask "${who}" the question below. Add whatever they need to know from your work here, so it can be understood on its own.\n\n${QUESTION}${question}`;

/** The question in a wake-up that carries an errand, or '' for one about mail, or nothing for neither. */
export function wokenFor(notification: string): string | undefined {
  if (notification.includes(MAIL_NOTICE)) return '';
  if (!notification.includes(ERRAND_PREFACE)) return undefined;
  return notification.split(QUESTION)[1]?.split('</system-reminder>')[0]?.trim() || undefined;
}
