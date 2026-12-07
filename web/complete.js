// Completing slash commands in the message box, like the tools' own prompts do.

/** The command being typed, while the message is still just `/something`. */
export function slashQuery(text) {
  const m = text.match(/^\/([\w:.-]*)$/);
  return m ? m[1].toLowerCase() : undefined;
}

/** Commands that start with what was typed come first, then ones that contain it. */
export function matchCommands(commands, query, limit = 8) {
  const starts = [];
  const contains = [];
  for (const c of commands) {
    const name = c.name.toLowerCase();
    if (name.startsWith(query)) starts.push(c);
    else if (query && (name.includes(query) || c.description.toLowerCase().includes(query))) contains.push(c);
  }
  return [...starts, ...contains].slice(0, limit);
}
