# AgentWatch: one live view of every AI agent on this machine

## Short answer

Yes, this is buildable, and it can stay small. Every agent tool on this machine already writes what it is doing to local files as it works. The software does not need to control the agents. It only needs to watch those files and the process table, translate each tool's format into one common shape, and draw a tree.

Mixing agents from different vendors in one view works for the same reason: each vendor gets a small adapter, and everything above the adapters is shared.

It is also a control panel, not only a viewer: from the same simple GUI you can send a message to an agent, approve or deny what it wants to do, and stop it.

There are three real limits, covered in detail below:

1. **Antigravity is the hardest to read.** It stores conversations as protobuf binaries, not readable text.
2. **Hierarchy across different tools is not recorded anywhere.** A Claude planner that hands work to a Codex agent leaves no "parent" field. It has to be inferred from the process tree or declared with a small convention.
3. **Messages can only reach agents that AgentWatch started.** An agent already running inside VS Code or the Antigravity window has no outside door for input. Those agents are view-only.

## What is on this machine today

Checked on 2026-12-07.

| Tool | Installed | Where it writes | Format | Difficulty |
|---|---|---|---|---|
| Claude Code | yes (2 sessions running) | `~/.claude/projects/<project>/<session>.jsonl`, `~/.claude/sessions/<pid>.json`, `~/.claude/plans/` | JSONL, one event per line | Easy |
| Codex CLI | yes (0.141.0) | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, `~/.codex/goals_1.sqlite` | JSONL + SQLite | Easy |
| Antigravity | yes | `~/.gemini/antigravity/conversations/`, `brain/`, `conversation_summaries.db` | Protobuf + SQLite | Hard |
| Cursor | yes | `~/.cursor/projects/` | Not inspected yet | Unknown |
| Ollama / llama.cpp | not installed | none | HTTP API when running | Medium |

## How it works

```
  Claude adapter ─┐
  Codex adapter ──┤
  Antigravity ────┼──> normalizer ──> in-memory state ──> UI (tree + live feed)
  Local-model ────┤        (agents + events)
  Process scanner ┘
```

### The common shape

Every adapter produces the same two records.

**Agent**: `id`, `source` (claude / codex / antigravity / local), `pid`, `cwd`, `model`, `title`, `status`, `parent_id`, `started_at`, `last_event_at`, `tokens_used`.

**Event**: `agent_id`, `time`, `kind` (user message / thinking / tool call / tool result / finished / error), `summary` (one line, for example "Edit app/Models/User.php" or "Bash: php artisan test").

### Status

Status comes from two signals combined:

- **Is the process alive?** Read from `/proc`.
- **What was the last event?** A tool call with no result yet means *running a tool*. An assistant turn that ended means *waiting for you*. No events for several minutes with a live process means *idle*. No process means *finished*.

## Adapters

### Claude Code (easy)

- `~/.claude/sessions/<pid>.json` exists once per running session, so it gives the list of live sessions and their PIDs directly.
- The session transcript is a JSONL file under `~/.claude/projects/`. Tail it with inotify. Each line is a user message, an assistant message, a tool call or a tool result.
- Subagents are recorded with a link back to the session that spawned them, which gives real parent-child hierarchy inside Claude Code.
- Plans are plain markdown in `~/.claude/plans/`.
- Optional and better: Claude Code **hooks** (`PreToolUse`, `PostToolUse`, `SubagentStop`, `Stop`, `SessionStart`) can POST each event to AgentWatch as it happens. This is more exact than tailing files, but it needs an entry in `~/.claude/settings.json`. Start with file tailing, add hooks later.

### Codex CLI (easy)

- Each session is a `rollout-*.jsonl` file. The first line is `session_meta` with the session id, `cwd`, model provider and `thread_source` (who started the thread).
- Later lines have types such as `task_started`, `task_complete`, `turn_aborted`, `response_item`, `event_msg` and `token_count`. These map directly to status and events.
- `goals_1.sqlite` holds goals, which is the closest thing Codex has to a plan.

### Antigravity (hard)

- Conversations are protobuf files with no published schema. `conversation_summaries.db` is SQLite and should be readable, so titles and timestamps are realistic.
- The `brain/` folder is where the agent keeps its task list and implementation plan as files. On this machine it is currently empty, so this needs to be confirmed with a live Antigravity task.
- Realistic first version: show that an Antigravity agent exists, its title, its workspace and whether it is active. Showing each step live may not be possible without reverse-engineering the protobuf.

### Local models (medium)

A model server only knows about requests, not about agents. Two parts are needed:

- **What is loaded**: Ollama `GET /api/ps`, llama.cpp `GET /slots`.
- **What the agent is doing**: put a small logging proxy between the agent and the model. The agent talks to `localhost:PORT` instead of the model server, the proxy forwards the request and records the messages and tool calls. This works with any agent that uses an OpenAI-compatible endpoint, which covers nearly all local setups.

### Process scanner (shared)

Reads `/proc` every second or two for known agent binaries. It gives PID, parent PID, working directory and start time. It also catches agents that have no adapter yet, so they still show up as "running, details unknown".

## Hierarchy

Three levels, from most to least reliable.

1. **Inside one tool.** Claude Code subagents and Codex threads record their parent. This is exact.
2. **Across tools, by process tree.** If a Claude session runs `codex exec ...` through its shell, the Codex process is a descendant of the Claude process. Walking parent PIDs in `/proc` reveals this with no cooperation from either tool.
3. **Across tools, by declaration.** For agents started separately, set an environment variable such as `AGENTWATCH_PARENT=<agent-id>` and `AGENTWATCH_ROLE=planner` when launching. The scanner reads it from `/proc/<pid>/environ`. A tiny wrapper script (`aw run --role worker --parent X codex ...`) makes this painless.

When none of these apply, agents are grouped by git repository, so everything working on the same project sits together.

Example of the target view:

```
shop-api/                                     3 agents
└─ Claude  "invoice rounding fix"             waiting for you     12m
   ├─ Claude subagent  Explore                reading files       40s
   └─ Codex  "write tests for rounding"       running: phpunit    3m
landing-site/                                 1 agent
└─ Antigravity  "checkout redesign"           active              8m
```

## Sending messages and deciding what agents do

Watching needs no cooperation from the agent. Controlling does: something has to own the agent's input. The plan uses one general mechanism and two tool-specific ones.

### General mechanism: start agents through AgentWatch

Agents started with `aw run claude`, `aw run codex` and so on (or with the "New agent" button in the GUI) run inside a **tmux** session that AgentWatch creates. That gives three things for every tool, including local-model agents:

- **Send a message**: AgentWatch types the text into the agent's terminal with `tmux send-keys`.
- **Interrupt or stop**: it sends Escape or Ctrl-C the same way, or kills the session.
- **Nothing is lost**: the agent keeps running if AgentWatch closes, and you can still open it in a normal terminal with `tmux attach`.

This requires tmux to be installed.

### Finished or idle sessions: resume with a message

Both main tools can continue a past session from the command line with a new message: `claude -p "<message>" --resume <session-id>` and `codex exec resume <session-id> "<message>"`. AgentWatch can use this for any session that is not currently open elsewhere, even one it did not start. It must not be used on a session that is live in another window, because two processes would write to the same conversation.

### Approvals: you decide before the agent acts

- **Claude Code**: a `PreToolUse` hook calls AgentWatch before each tool runs and waits for the answer. The GUI shows "Claude wants to run: `php artisan migrate`" with **Approve** and **Deny** buttons, and the hook returns that decision. This works for every Claude session on the machine, including the ones inside VS Code, because hooks are global settings.
- **Codex and others**: when the agent shows its own approval prompt in the terminal, AgentWatch detects it and answers it through tmux with the key you chose.

A rules list keeps this from becoming noise: for example always allow reads, always ask for `git push` and database commands.

### What you can control, by agent

| Agent | Send message | Approve / deny | Stop |
|---|---|---|---|
| Claude Code started by AgentWatch | yes | yes | yes |
| Claude Code inside VS Code | no (resume after it ends) | yes, through the hook | by killing the process |
| Codex started by AgentWatch | yes | yes | yes |
| Codex started elsewhere | no (resume after it ends) | no | by killing the process |
| Local-model agent started by AgentWatch | yes | if it prompts in the terminal | yes |
| Antigravity | no | no | no |

## The GUI

One window, three areas, nothing else.

```
┌──────────────────────────┬──────────────────────────────────────────┐
│ AGENTS        [+ New]    │ Codex · "write tests for rounding"       │
│                          │ shop-api · running 3m · 41k tokens       │
│ shop-api/                ├──────────────────────────────────────────┤
│  ▾ Claude  invoice fix ● │ 14:02  Read  InvoiceService.php          │
│     Explore subagent   ● │ 14:02  Edit  tests/InvoiceTest.php       │
│     Codex  write tests ● │ 14:03  Bash  vendor/bin/phpunit ...      │
│ landing-site/            │ 14:03  ⚠ wants to run: git push          │
│  ▸ Antigravity  redesign │        [ Approve ]  [ Deny ]             │
│                          ├──────────────────────────────────────────┤
│ ● running  ● waiting     │ Message this agent...          [ Send ]  │
│ ● needs you ○ finished   │ [ Stop ]  [ Open in terminal ]           │
└──────────────────────────┴──────────────────────────────────────────┘
```

- **Left**: the agent tree, grouped by project, with a coloured status dot. Agents that need a decision float to the top.
- **Right, top**: the live activity of the selected agent, one line per action, with approval requests inline.
- **Right, bottom**: a message box and the Stop button. For view-only agents the box is disabled and says why.
- A tray icon shows a count of agents waiting for you, with a desktop notification when one needs a decision.

## Recommended stack

- **One Node.js (TypeScript) process.** Node 22 is already installed. It runs the adapters, holds state in memory, drives tmux and serves the UI.
- **A real desktop window with Tauri** (Rust is installed), showing a local page updated over Server-Sent Events. It is built as a web page first, so it can be developed in a browser and wrapped in the window with the tray icon afterwards.
- **File watching** with `chokidar` (inotify underneath). **SQLite reads** with `better-sqlite3`, opened read-only.
- **tmux** for every agent AgentWatch starts.
- **No database** in the first version. State is rebuilt from the files on start.

## Build order

| Phase | Result | Rough size |
|---|---|---|
| 1 | Process scanner + Claude adapter + flat list in the browser | 1 day |
| 2 | Codex adapter, live event feed, status detection | 1 day |
| 3 | Tree view: subagents, process-tree parents, grouping by repo | 1–2 days |
| 4 | `aw run` in tmux, "New agent" button, message box, Stop | 2 days |
| 5 | Approvals: Claude hook, terminal prompt detection, rules list | 2 days |
| 6 | Tauri window, tray icon, notifications, plan/goal display | 1–2 days |
| 7 | Local-model proxy | 1–2 days |
| 8 | Antigravity: summaries DB first, then see how far `brain/` goes | open-ended |

Phases 1 to 3 give a useful viewer for Claude and Codex. Phases 4 and 5 turn it into the control panel.

## Risks

- **Formats are not stable contracts.** These files are internal to each tool and change between versions. Keep each adapter small and tolerant: skip lines it does not understand, never crash.
- **Privacy.** Transcripts contain code, prompts and sometimes secrets. Bind to `127.0.0.1` only, never write copies elsewhere, and open every source read-only.
- **The control side must be locked down.** Once the app can type into agents and approve commands, anything that can reach its local port can do the same, including a malicious web page open in your browser. Bind to `127.0.0.1`, require a random token generated at start on every request, and reject requests whose `Origin` is not the app itself.
- **Approval hooks must fail safe.** If AgentWatch is closed, the Claude hook should fall back to Claude's normal permission prompt, not block every tool or allow everything.
- **Terminal prompt detection is fragile.** Answering Codex prompts through tmux depends on recognising the prompt text, which changes between versions. When the prompt is not recognised, show the raw terminal and let you answer by hand.
- **Build the viewer before the controls.** Reading files stays strictly read-only; all control goes through tmux, the resume commands and the hook, never by editing an agent's own files.
- **Check existing tools before phase 1.** Dashboards for single vendors already exist, and Claude Code and Codex both support OpenTelemetry export. A quick search may save work, although a single cross-vendor tree with hierarchy is the part least likely to exist already.
