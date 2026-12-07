# AgentWatch: one live view of every AI agent on your machines

## Short answer

Yes, this is buildable, and it can stay small. Every agent tool on this machine already writes what it is doing to local files as it works. The software does not need to control the agents. It only needs to watch those files and the process table, translate each tool's format into one common shape, and draw a tree.

Mixing agents from different vendors in one view works for the same reason: each vendor gets a small adapter, and everything above the adapters is shared.

It is cross-platform: the desktop app runs on Linux, Windows and macOS, and a phone can act as a remote control for a desktop that is running agents.

It is also a control panel, not only a viewer: from the same simple GUI you can send a message to an agent, approve or deny what it wants to do, and stop it.

There are three real limits, covered in detail below:

1. **Antigravity is the least certain to read.** Its formats are internal: conversations are protobuf, with readable transcripts beside them in the IDE only.
2. **Hierarchy across different tools is not recorded anywhere.** A Claude planner that hands work to a Codex agent leaves no "parent" field. It has to be inferred from the process tree or declared with a small convention.
3. **Messages can only reach agents that AgentWatch started.** An agent already running inside VS Code or the Antigravity window has no outside door for input. Those agents are view-only.

## Platforms

| Platform | Role | Notes |
|---|---|---|
| Linux | Full app: watch and control | The only platform inspected so far |
| macOS | Full app: watch and control | Agent tools use the same `~/.claude`, `~/.codex` style folders |
| Windows | Full app: watch and control | Same folders under `%USERPROFILE%`; agents running inside WSL need the WSL filesystem watched as well |
| Android / iOS | Remote control only | Agents do not run on a phone. The phone connects to a desktop running AgentWatch |

Three design rules follow from this:

- **No operating-system-specific calls in the core.** The process list comes from a cross-platform library, file watching from `chokidar`, and every folder location from one per-platform path table. Nothing reads `/proc` directly or depends on tmux.
- **One background service, several screens.** The service does the watching and controlling on the machine where the agents run. The desktop window, a browser tab and the phone are all just screens connected to it.
- **Paths are verified per platform before an adapter is called supported.** The file locations in this plan were checked on Linux only. Antigravity and Cursor in particular store data in different places on each system.

## What is on the first test machine

Linux, checked on 2026-12-07.

| Tool | Installed | Where it writes | Format | Difficulty |
|---|---|---|---|---|
| Claude Code | yes (2 sessions running) | `~/.claude/projects/<project>/<session>.jsonl`, `~/.claude/sessions/<pid>.json`, `~/.claude/plans/` | JSONL, one event per line | Easy |
| Codex CLI | yes (0.141.0) | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, `~/.codex/goals_1.sqlite` | JSONL + SQLite | Easy |
| Antigravity | yes | `~/.gemini/antigravity-ide/brain/`, `conversations/`; `~/.gemini/antigravity/conversation_summaries.db` | JSONL + SQLite (some protobuf) | Medium |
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

- **Is the process alive?** Read from the operating system's process list.
- **What was the last event?** A tool call with no result yet means *running a tool*. An assistant turn that ended means *waiting for you*. No events for several minutes with a live process means *idle*. No process means *finished*.

## Adapters

### Claude Code (easy)

- `~/.claude/sessions/<pid>.json` exists once per running session, so it gives the list of live sessions and their PIDs directly.
- The session transcript is a JSONL file under `~/.claude/projects/`. Tail it with a file watcher. Each line is a user message, an assistant message, a tool call or a tool result.
- Subagents are recorded with a link back to the session that spawned them, which gives real parent-child hierarchy inside Claude Code.
- Plans are plain markdown in `~/.claude/plans/`.
- Optional and better: Claude Code **hooks** (`PreToolUse`, `PostToolUse`, `SubagentStop`, `Stop`, `SessionStart`) can POST each event to AgentWatch as it happens. This is more exact than tailing files, but it needs an entry in `~/.claude/settings.json`. Start with file tailing, add hooks later.

### Codex CLI (easy)

- Each session is a `rollout-*.jsonl` file. The first line is `session_meta` with the session id, `cwd`, model provider and `thread_source` (who started the thread).
- Later lines have types such as `task_started`, `task_complete`, `turn_aborted`, `response_item`, `event_msg` and `token_count`. These map directly to status and events.
- `goals_1.sqlite` holds goals, which is the closest thing Codex has to a plan.

### Antigravity (medium)

- The IDE writes a readable transcript per conversation, `brain/<id>/.system_generated/logs/transcript.jsonl`, one step per line, with the plan and task list as Markdown files beside it. That is enough to follow it step by step.
- The project folder is only in a protobuf blob inside `conversations/<id>.db`. AgentWatch reads just the folder address from it.
- The standalone app has no transcripts, only `conversation_summaries.db`: title, workspace, status and parent.
- No readable model or token counts.

### Local models (medium)

A model server only knows about requests, not about agents. Two parts are needed:

- **What is loaded**: Ollama `GET /api/ps`, llama.cpp `GET /slots`.
- **What the agent is doing**: put a small logging proxy between the agent and the model. The agent talks to `localhost:PORT` instead of the model server, the proxy forwards the request and records the messages and tool calls. This works with any agent that uses an OpenAI-compatible endpoint, which covers nearly all local setups.

### Process scanner (shared)

Reads the process list every second or two for known agent binaries, through a cross-platform library so the same code runs on Linux, Windows and macOS. It gives PID, parent PID, working directory and start time. It also catches agents that have no adapter yet, so they still show up as "running, details unknown".

## Hierarchy

Three levels, from most to least reliable.

1. **Inside one tool.** Claude Code subagents and Codex threads record their parent. This is exact.
2. **Across tools, by process tree.** If a Claude session runs `codex exec ...` through its shell, the Codex process is a descendant of the Claude process. Walking parent process IDs reveals this with no cooperation from either tool.
3. **Across tools, by declaration.** For agents started separately, launch them through a small wrapper: `aw run --role worker --parent X codex ...`. The wrapper tells AgentWatch the role and parent directly when it starts the agent. Reading another process's environment variables is easy on Linux but restricted on macOS and Windows, so the plan does not rely on it.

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

Agents started with `aw run claude`, `aw run codex` and so on (or with the "New agent" button in the GUI) run inside a **terminal that the AgentWatch service owns** (a pseudo-terminal, created with `node-pty`, which works on Linux, macOS and Windows). That gives three things for every tool, including local-model agents:

- **Send a message**: AgentWatch types the text into the agent's terminal.
- **Interrupt or stop**: it sends Escape or Ctrl-C the same way, or kills the session.
- **Nothing is lost**: the agent belongs to the background service, not to the window, so closing the window does not stop it. The agent's real terminal is shown inside the app ("Open in terminal"), so you can always take over by hand.

If the background service itself stops, the agents it started stop with it. Their sessions can be resumed afterwards with the commands below.

### Finished or idle sessions: resume with a message

Both main tools can continue a past session from the command line with a new message: `claude -p "<message>" --resume <session-id>` and `codex exec resume <session-id> "<message>"`. AgentWatch can use this for any session that is not currently open elsewhere, even one it did not start. It must not be used on a session that is live in another window, because two processes would write to the same conversation.

### Approvals: you decide before the agent acts

- **Claude Code**: a `PreToolUse` hook calls AgentWatch before each tool runs and waits for the answer. The GUI shows "Claude wants to run: `php artisan migrate`" with **Approve** and **Deny** buttons, and the hook returns that decision. This works for every Claude session on the machine, including the ones inside VS Code, because hooks are global settings.
- **Codex and others**: when the agent shows its own approval prompt in the terminal, AgentWatch detects it and answers it in the terminal it owns with the key you chose.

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

Every piece is chosen because it runs unchanged on Linux, Windows and macOS.

- **One background service in Node.js (TypeScript).** It runs the adapters, holds state in memory, owns the agents' terminals and serves the UI.
- **One web UI, used everywhere.** The same page is the desktop window, a browser tab and the phone screen. It is updated over Server-Sent Events and is responsive, so the three-area layout collapses to one column on a phone.
- **Desktop window with Tauri 2**, which builds for Linux, Windows and macOS from one codebase and bundles the Node service alongside it. It adds the tray icon and notifications.
- **File watching** with `chokidar`. **SQLite reads** with `better-sqlite3`, opened read-only. **Process list** from a cross-platform library such as `systeminformation`.
- **`node-pty`** for every agent AgentWatch starts, with `xterm.js` to show that terminal inside the app.
- **No database** in the first version. State is rebuilt from the files on start.

## Phone as a remote control

The phone shows the same tree and activity feed, and can approve, deny, send a message or stop an agent. It never runs agents itself.

- **First version: no app store.** The background service serves the same web UI to the phone's browser, which can be added to the home screen. This works on Android and iOS on day one.
- **Later: a native app.** Tauri 2 can build the same UI for Android and iOS. The reason to do it is push notifications when an agent needs a decision, which a browser page handles poorly.
- **Connection.** The phone must reach the desktop. Start with the same Wi-Fi network or a private network such as Tailscale or WireGuard. Pair once by scanning a QR code shown in the desktop app, which gives the phone its own revocable token.
- **Never open the service to the public internet.** It can type into agents that run commands on the desktop.

## How this fits the operating plan

[docs/OPERATING_PLAN.md](docs/OPERATING_PLAN.md) describes how the agents are organised: roles, model tiers, the pipeline and the human gates. AgentWatch is where that organisation becomes visible and where the gates are answered.

| Operating plan | In AgentWatch |
|---|---|
| Roles: planner, coder, test-writer, reviewer, chore agents | A `role` on every agent, shown in the tree. Read from the subagent name where the tool records it, or from `aw run --role` |
| Pipeline: Spec, Plan, Implement, Test, Review, Merge | A `stage` on every task, so the tree can be grouped by task and show where each one stands |
| Two human gates: the plan and the merge | Two approval cards in the GUI and on the phone: "Plan ready, approve?" and "PR green and reviewed, merge?" |
| Model tier per role | The model shown on each agent, with a warning when a role runs on a tier above the one planned for it |
| Metric: cost per merged PR | Token counts from the transcripts turned into cost per agent, per task and per merged PR |
| Guardrail: human approval for migrations, deploys, auth, payments, secrets | Default "always ask" entries in the approval rules list |
| Support and marketing agents | The same tree and gates, grouped by function instead of by repository |

This adds three fields to the common agent record: `role`, `stage` and `cost`.

## Build order

| Phase | Result | Rough size |
|---|---|---|
| 1 | Process scanner + Claude adapter + flat list in the browser | 1 day |
| 2 | Codex adapter, live event feed, status detection | 1 day |
| 3 | Tree view: subagents, process-tree parents, grouping by repo | 1–2 days |
| 4 | `aw run` with an owned terminal, "New agent" button, message box, Stop | 2 days |
| 5 | Approvals: Claude hook, terminal prompt detection, rules list | 2 days |
| 6 | Tauri window, tray icon, notifications, plan/goal display (Linux) | 1–2 days |
| 7 | Local-model proxy | 1–2 days |
| 8 | Roles, pipeline stages, the two gates and cost per task from the operating plan | 2–3 days |
| 9 | macOS and Windows: verify folder locations, fix differences, build installers | 3–5 days |
| 10 | Phone: responsive layout, QR pairing, access over a private network | 2–3 days |
| 11 | Native Android and iOS apps with push notifications | open-ended |
| 12 | Antigravity: summaries DB first, then see how far `brain/` goes | open-ended |

Phases 1 to 3 give a useful viewer for Claude and Codex. Phases 4 and 5 turn it into the control panel. Cross-platform rules apply from phase 1, so phase 9 is verification and packaging, not a rewrite.

## Risks

- **Formats are not stable contracts.** These files are internal to each tool and change between versions. Keep each adapter small and tolerant: skip lines it does not understand, never crash.
- **Privacy.** Transcripts contain code, prompts and sometimes secrets. Bind to `127.0.0.1` by default, never write copies elsewhere, and open every source read-only.
- **The control side must be locked down.** Once the app can type into agents and approve commands, anything that can reach its local port can do the same, including a malicious web page open in your browser. Bind to `127.0.0.1`, require a random token generated at start on every request, and reject requests whose `Origin` is not the app itself.
- **Approval hooks must fail safe.** If AgentWatch is closed, the Claude hook should fall back to Claude's normal permission prompt, not block every tool or allow everything.
- **Terminal prompt detection is fragile.** Answering Codex prompts in the terminal depends on recognising the prompt text, which changes between versions. When the prompt is not recognised, show the raw terminal and let you answer by hand.
- **Build the viewer before the controls.** Reading files stays strictly read-only; all control goes through the owned terminal, the resume commands and the hook, never by editing an agent's own files.
- **Check existing tools before phase 1.** Dashboards for single vendors already exist, and Claude Code and Codex both support OpenTelemetry export. A quick search may save work, although a single cross-vendor tree with hierarchy is the part least likely to exist already.
- **Remote access widens the attack surface.** Phone access means the service listens beyond `127.0.0.1`. It must be off by default, limited to paired devices with revocable tokens, encrypted, and reachable only over a private network.
- **Windows and macOS are unverified.** Folder locations, terminal behaviour and process details were checked on Linux only. Expect differences, especially for agents running inside WSL and for Antigravity and Cursor.
- **iOS and app stores add cost.** A native iOS build needs a Mac and a paid developer account. The browser version avoids both.
