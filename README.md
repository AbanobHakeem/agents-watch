# The AI Side

One live view of every AI agent you are running: what each one is doing, how they relate to each other, and a simple window to message them, approve their actions or stop them.

- **Across vendors at once:** Claude Code, Codex, Antigravity and local models.
- **Cross-platform:** Linux, Windows and macOS, with the phone as a remote control.

**Status: phase 12 of the [build order](PLAN.md#build-order).** It shows Claude Code, Codex and Antigravity sessions in the browser as a tree, grouped by git repository, updated as they work. Click an agent to follow its activity live. Agents started through AgentWatch can also be messaged, interrupted and stopped, and you can approve or deny what agents want to do. It shows each agent's plan or goal and can notify you. Local models show up through a small proxy. Each branch is tracked as a task with a pipeline stage and an estimated cost. The desktop window and tray icon (phase 6) and the native phone apps (phase 11) are not built. It installs as a package and can be used from your phone, but has only been run on Linux.

How a parent is found:

- **Recorded by the tool:** Claude Code subagents and Codex subagent threads.
- **From the process tree:** an agent started from another agent's shell. Codex does not say which process owns a session, so it is linked only when one session was created as one process started; when that is unclear, no link is made.

Codex sessions count as alive while any Codex process is running, and are listed for 24 hours after their last activity. Claude subagents are listed for 30 minutes after theirs.

## Run it

Needs Node.js 22.18 or newer. On Linux, installing also needs Python, `make` and a C++ compiler, to build the terminal library.

```sh
npm install
npm start
```

Open the link it prints. The link contains a random access token made at start; the service only listens on `127.0.0.1` (unless you turn on [phone access](#use-it-from-your-phone)) and refuses requests without that token. Anyone who has the link can type into the agents it started, so do not share it. The page can only start Claude Code and Codex; starting other commands needs the token in `~/.agentwatch/service.json`, which only your user can read.

## Install it

To use it without the source folder, build a package and install that:

```sh
npm install
npm pack                                   # makes agentwatch-0.1.0.tgz
npm install -g ./agentwatch-0.1.0.tgz
aw start
```

The `.tgz` file can be copied to another computer with Node.js and installed there with the same command. Run `aw hooks uninstall` before removing the package, so Claude Code is not left pointing at a file that is gone.

## Use it from your phone

Off unless you ask for it:

```sh
aw start --phone              # or: npm start -- --phone
```

Then press **Phone** on the page, **Pair a phone**, and scan the code with the phone's camera. Both must be on the same network.

The first time, the phone warns that it does not know the certificate, because your computer made it itself. Before continuing, check that the SHA-256 fingerprint the phone shows is the one under the code.

| A paired phone can | It cannot |
|---|---|
| See the agents, their activity and plans | Open an agent's terminal |
| Approve and deny requests, and answer the two gates | Start new agents |
| Message, interrupt and stop agents | Send messages starting with `!` or `/`, which run commands or change settings |
| | Pair or remove phones |

- **Remove** a phone from the same dialog; it is cut off at once.
- It listens on one private network address, on port 7319 (`AW_PHONE_PORT`), over HTTPS. If there are several networks, name one: `--phone 192.168.1.20`.
- **Never forward this port from your router or otherwise put it on the internet.** To reach it away from home, use a private network such as Tailscale or WireGuard and give `--phone` that address.
- If your computer's address changes, pair again. A firewall may need to allow the port.
- Making the certificate needs `openssl`, which macOS and Linux have and Git for Windows includes.
- The phone is told about new requests only while the page is open on it. Push notifications would need the native apps (phase 11).

## Windows and macOS

Neither has been tried on a real machine yet. After installing, run:

```sh
aw doctor
```

It checks the process list and the terminal, and shows which agent folders it found. It prints counts and locations, with your home folder shown as `~`, so it is safe to paste into a bug report.

On Windows, agents running inside WSL are not seen from Windows: run AgentWatch inside WSL for those.

## Control an agent

Start it from the page with **+ New agent**, or from your own terminal:

```sh
npm link          # once, to get the `aw` command (not needed if you installed the package)
cd my-project
aw run claude     # or: aw run codex, aw run --role reviewer claude
```

You use it as usual, and it also appears on the page with its live terminal. Ctrl+] detaches and leaves it running; `aw ls` and `aw attach <id>` bring it back. Closing AgentWatch stops the agents it started.

| Agent | Message and interrupt | Stop |
|---|---|---|
| Started through AgentWatch | yes | yes |
| Claude Code started elsewhere | no | yes, by ending its process |
| Anything else started elsewhere | no | no |

The message box is locked while an agent is asking a question, so a message cannot answer a permission prompt by accident. For Codex this depends on recognising its question: when in doubt, look at its terminal.

## Approve and deny

```sh
aw hooks install     # once; `aw hooks uninstall` removes it
```

This adds two hooks to `~/.claude/settings.json` (the previous file is kept beside it). It applies to **every** Claude Code session on the machine, including ones in VS Code. When Claude is about to ask you for permission, the request also appears at the top of the page with **Approve** and **Deny**. Claude's own prompt stays up, so answer in either place.

Claude carries on as it normally would whenever AgentWatch is closed, no page is open, or anything goes wrong. The hooks never approve anything on their own.

**Rules** live in `~/.agentwatch/rules.json` and apply while AgentWatch is running:

```json
{ "rules": [
  { "action": "ask",   "tool": "Bash", "match": "git push*" },
  { "action": "deny",  "tool": "Bash", "match": "*drop database*" },
  { "action": "allow", "tool": "Bash", "match": "npm test*" }
] }
```

- `ask` makes Claude ask even where its own settings or auto mode would not. In a non-interactive run (`claude -p`) with nobody to ask, that means refused.
- `deny` refuses. `allow` skips the question, but Claude's own deny and ask rules still apply, and an `allow` never covers a chained or redirected command.
- The defaults only ask: pushes, `gh pr merge`, `rm -rf`, migrations, deploys, secret files, and changes to files whose path points at authentication, payments or credentials. They are a reminder, not a sandbox: a command can be written so no pattern recognises it.

The defaults are written to `rules.json` the first time AgentWatch runs. If yours is from an earlier version, delete it to get the current ones, or add the new lines by hand.

**Codex** needs no setup for agents started through AgentWatch: its approval question is read from the terminal and shown the same way. The rules above do not apply to Codex.

On Windows, Claude Code also runs commands through a PowerShell tool. `ask` and `deny` rules written for `Bash` cover it too; `allow` rules do not, unless they name `PowerShell`.

Approvals are only accepted from the page, not with the token on disk. Still, an agent runs as your user: this is a convenience and a guard against mistakes, not protection against a hostile agent.

## Plans and notifications

- **Plan tab:** Claude Code plans (from `~/.claude/plans`) and Codex checklists. Codex goals show above the activity feed.
- **Notifications:** turn them on with the button in the header. While you are looking elsewhere, it tells you when an agent needs a decision, asks a question or finishes its turn. They need the page to stay open, and leave out commands and prompts.

## Roles, tasks and cost

This follows the [operating plan](docs/OPERATING_PLAN.md).

- **Task:** a git branch other than `main` or `master`. **Group by task** shows each one with its stage: spec, plan, implement, test, review, merge, merged.
- **Role:** the subagent's name (`planner`, `implementer`, `test-writer`, `reviewer`), or `aw run --role`. The roles working on a task move its stage; you can always set it yourself. With no role to go on, it says "implement".
- **Costly model:** a warning when a role runs on a higher model tier than the plan gives it.
- **Plan gate:** with the hooks installed, a Claude plan appears as "Plan ready, approve?". No rule can approve it for you.
- **Merge gate:** when a reviewer finishes, the task asks "Merge?". AgentWatch does not merge or read CI: you check the pull request and say when it is merged. An agent running `gh pr merge` is also asked about.
- **Cost:** Claude tokens at API prices, per agent, per task and per merged task over 7 days. On a subscription you do not pay these amounts. Codex and local models are not priced, and a `+` marks a total that leaves something out. Only sessions seen while AgentWatch was running are counted. Tasks are kept in `~/.agentwatch/tasks.json`.
- **Support and marketing:** `aw run --function support claude` lists an agent under that function instead of its repository.

## Antigravity

View only, and nothing to set up. Conversations are listed for 24 hours after their last activity.

| | What you see |
|---|---|
| Antigravity IDE | Title, project, activity step by step, status and plan |
| Antigravity app | Title, project and status, but no activity |

Tokens, cost and models are not shown, and nothing can be sent to these agents. Its files are an internal format that an update can change. It has been checked against past conversations on Linux, not yet against one running live.

## Local models

A model server sees requests, not agents, so point your agent at AgentWatch's proxy instead of the model. It forwards everything unchanged and shows the conversation on the page.

```sh
npm start                                            # proxies to Ollama on port 11434
AW_MODEL_URL=http://127.0.0.1:8080 npm start         # or another server, e.g. llama.cpp
```

Then give the agent `http://127.0.0.1:7318` as its server (`http://127.0.0.1:7318/v1` for OpenAI-compatible tools). `AW_PROXY_PORT` changes the port.

- Understands `/v1/chat/completions` and Ollama's `/api/chat`; every other path is passed through unrecorded.
- Requests carry no session id, so a conversation is recognised by how it begins. Send an `x-agentwatch-agent: <name>` header to name an agent yourself.
- These agents are view-only: they cannot be messaged or stopped from the page.
- Conversations are kept in memory only.

```sh
npm test           # unit and end-to-end tests
npm run typecheck
```

CI runs both on Linux, Windows and macOS.

## Layout

| Folder | What is in it |
|---|---|
| `src/platform/` | Everything that differs between operating systems: folder locations, the process list |
| `src/adapters/` | One adapter per agent tool, translating its files into the common shape. Read-only |
| `src/core/` | The common `Agent` and `Event` records, the in-memory store and cross-tool parent links |
| `src/server.ts` | The local HTTP service: API, live streams and the page |
| `src/cli.ts` | The `aw` command |
| `web/` | The page itself, plain HTML and JavaScript with no build step |

## Design

- [PLAN.md](PLAN.md): the software that shows and controls the agents.
- [docs/OPERATING_PLAN.md](docs/OPERATING_PLAN.md): how the agents are organised, with roles, model tiers, the pipeline and the human approval gates.

Open source under the [MIT License](LICENSE). Ideas and contributions are welcome through issues.
