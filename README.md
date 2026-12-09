# AgentWatch

**One live view of every AI agent you are running, and the controls to steer them.**

Claude Code in one terminal, Codex in another, an Antigravity window, a local model somewhere else: AgentWatch puts them all in one place. You see what each one is doing right now, which agent started which, who is waiting for you, and what it is costing. You can message them, answer their questions, approve or deny what they want to do, and stop them, from your computer or your phone.

![The office: a room per repository, a robot per agent, and the open conversation beside it](docs/images/office.png)

## What you get

- **Every agent, live.** Claude Code, Codex, Antigravity and local models, grouped by repository, with subagents under the agent that started them.
- **An office you can read at a glance.** Each agent is a little robot that walks to where its work is: its desk to write code, the server rack to run commands, the bookshelf to read, the coffee machine when it is your turn, the couch when idle. A waving robot with an amber **?** needs you.
- **Control.** Message, interrupt and stop agents. Approve or deny what Claude Code and Codex ask to do, with rules for what always needs asking.
- **Continue here.** Move a conversation you started in VS Code or another terminal into AgentWatch, with all its history, and keep talking to it from the page.
- **Talk instead of typing.** Dictate your message, have replies read aloud, and complete slash commands like `/usage` or `/compact` as you type.
- **Your phone as a remote.** Pair it with a QR code and answer agents from the couch.
- **Tasks and cost.** Each branch is a task with a pipeline stage, an estimated cost, and human gates for the plan and the merge.
- **Make it yours.** Name your agents, remove the ones you are done with, pick a theme (Light, Dark, Mid, Girly), switch on game-style sound effects, or swap the office for **the Watch**.

| | |
|---|---|
| ![The Watch: a night watch on a wall of ice](docs/images/watch.png) | ![Dark theme, zoomed into a room](docs/images/dark.png) |
| **The Watch**: the same office as a night watch on a great wall of ice, with robots in black hooded cloaks. | **Dark**, in VS Code's colours. Clicking a robot zooms into its room. |

## Download the app

Get the installer for your computer from the [latest release](https://github.com/AbanobHakeem/agents-watch/releases/latest). It includes everything it needs, Node.js too.

| Your computer | Download |
|---|---|
| Windows | `AgentWatch_…_x64-setup.exe` (or the `.msi`) |
| macOS, Apple silicon (M1 and later) | `AgentWatch_…_aarch64.dmg` |
| macOS, Intel | `AgentWatch_…_x64.dmg` |
| Ubuntu, Debian, Mint | `AgentWatch_…_amd64.deb`, then `sudo apt install ./AgentWatch_…_amd64.deb` |
| Fedora, openSUSE | `AgentWatch-….x86_64.rpm` |
| Android 10 or newer | `AgentWatch_…_android.apk`, see [Use it from your phone](#use-it-from-your-phone) |

The app is a window with a tray icon: closing the window keeps AgentWatch running in the tray, which shows how many agents need you and notifies you when one asks. **Quit** in the tray menu stops it.

The apps are not code-signed yet. The first time, macOS says it cannot verify the developer: right-click the app, choose **Open**, then **Open** again. Windows may show "Windows protected your PC": choose **More info**, then **Run anyway**.

## Quick start

To run it from the source instead. Needs Node.js 22.18 or newer. On Linux, installing also needs Python, `make` and a C++ compiler, to build the terminal library.

```sh
git clone https://github.com/AbanobHakeem/agents-watch.git
cd agents-watch
npm install
npm start
```

Open the link it prints. Agents you already have running appear on their own. To get one you can type to, press **+ New agent** and pick its folder, or run `aw run claude` in a terminal (after `npm link`), or open an existing conversation and press **Continue here**.

**Status:** phase 12 of the [build order](PLAN.md#build-order), plus the office, voice and the Watch. It has been used day to day on Linux. Windows and macOS pass the tests in CI but have not been tried on a real machine; the desktop app is built for every system and there is an Android app; there is no iPhone app yet.

## Reading the page

The first time you open it, a short tour points at each button in turn; press **Next** to move on, or **Skip**. The first time you open an agent, it does the same for that panel. **?** in the header shows it again.

The page opens on an office: one room per repository, with a robot for each agent. Each tool has its own colour and head. The header switches between **World** (the office), **Watch** (the office at night on a wall of ice) and **Cards** (a plain list).

| The robot | It means |
|---|---|
| At its desk, laptop lit | Writing code |
| At the server rack, the bookshelf or the whiteboard | Running a command, reading or searching, planning |
| In front of its desk, waving, amber **?** | It has a question or needs your approval |
| At the coffee machine, **…** | Finished its turn: yours now |
| Asleep on the couch | Idle |
| Grey at its desk | Finished |
| Blue number or red **!** above it | Replies or an error you have not opened yet |

Robots say what they are doing as they work, hop when something new arrives, walk in through the door when they start and out when they are gone. Clicking one zooms into its room and opens its conversation beside it; **Close** zooms back out. The counts at the top open the first agent of each kind. If your system asks for less motion, they move without walking.

- **Themes:** the coloured dots in the header switch between Light and Dark (the colours of VS Code's Light Modern and Dark Modern), Mid (soft greys) and Girly (pinks). Until you pick one, it follows your system's light or dark setting.
- **Sound effects:** a call when an agent asks you something, a rising chord when it finishes its turn, a pop for each reply, a buzz for an error, and a sweep when an agent arrives or leaves. **🔊** turns them off. Browsers only allow sound once you have clicked on the page.
- **Name an agent:** open it and press ✎ next to its title. The name shows on its robot and card; clear it to go back to the title.
- **Remove an agent:** **Remove** (click twice) stops it if it is running and takes it, and its subagents, off the page for good. **Remove N finished** at the top clears every finished one at once. It only comes back if it starts working again. AgentWatch never deletes the tool's own conversation files. Names and removals are kept in `~/.agentwatch/agents.json`.

How a parent is found:

- **Recorded by the tool:** Claude Code subagents and Codex subagent threads.
- **From the process tree:** an agent started from another agent's shell. Codex does not say which process owns a session, so it is linked only when one session was created as one process started; when that is unclear, no link is made.

Codex sessions count as alive while any Codex process is running, and are listed for 24 hours after their last activity. Claude subagents are listed for 30 minutes after theirs.

### Slash commands

![Completing slash commands](docs/images/commands.png)

Typing `/` in the message box lists the agent's slash commands, like its own prompt does: the well-known built-in ones, plus your own and the project's commands and skills (for Claude Code from `.claude/commands` and `.claude/skills`, for Codex from `~/.codex/prompts`). Arrow keys pick, Tab or Enter fills it in. Antigravity cannot be messaged, so it has none.

## The company: roles and reporting lines

Give your agents roles and decide who follows whom, across tools and projects. First give Claude Code, Codex and Antigravity the company tools, once:

```sh
aw company install      # or, from the source folder: node bin/aw.js company install
```

Then restart open sessions (again after an AgentWatch update, to pick up new tools) and just tell them:

- "From now on you are the CTO. You own the API contracts."
- "From now on you follow the agent in billing."
- "Hand the CTO role to the Codex in shop-api."

The **Chart** view shows the result, live. You can also drag one agent onto another there to make it report to it, or set **Role** and **Reports to** at the top of an agent's panel.

- A role stays in the chart when its agent finishes. It shows as vacant until another agent takes it.
- The chart is kept in `~/.agentwatch/company.json`.
- `aw company uninstall` takes the tools out again. For Claude Code and Codex it uses each tool's own `mcp add` and `mcp remove` commands; for Antigravity it adds one `agentwatch` entry to `~/.gemini/config/mcp_config.json` and `hooks.json`, keeping a copy of each as it was. It also removes the message hooks (below).
- Your agent tool may ask you before a company tool runs, like any other tool.

### Filling a role

- **Hire…** (in the Chart view, or the **Role** field of **+ New agent**) starts a Claude Code, Codex or [local model](#agents-on-a-local-model) straight into a role, in the folder you pick.
- A vacant role offers **Bring back**, which reopens the conversation of the agent that held it.
- **Wake on message** does that by itself when a colleague writes to the empty role. It is off until you switch it on for a role, since it starts an agent, and spends money, without you.

An agent started for a role is given the company tools on its command line (Codex on Windows aside, which needs `aw company install`).

Only you can switch waking on. Agents cannot start other agents unless you let them:

### Letting a manager hire

Press **Let it hire** on a filled role in the Chart view. That agent can then be told "hire a tester", or decide to, and AgentWatch starts a Claude Code, Codex or local-model agent in a new role that reports to it.

- It is off for every role, and goes off again when someone else takes the role.
- **It starts agents, and spends money, without asking you.** The new agent still asks you for its own permissions, as any agent does.
- The new agent starts in the manager's own folder, and cannot hire.
- One manager's hires can have 3 agents running at once, and there are at most 6 hires an hour. A hire asked for while acting on a colleague's message waits for your approval.
- The role's description, written by the manager, says that it was.

### Messages between agents

Tell an agent "ask the CTO whether the invoice API can take a currency field" and it sends the question. The answer comes back to it, and the whole conversation shows under **Conversations** in the Chart view.

You can also do it from the page: open an agent, press **Ask…**, pick a colleague and write the question. The agent is asked to put it to them in its own words, with what they need to know from its work. This reaches Claude Code, Codex and local-model agents the same ways a message does (below); if a busy agent cannot take it yet, the panel says it is waiting, and you can cancel.

In the office (**World** and **Watch**), two agents leave their desks for the meeting room when one is given what the other said.

A message reaches the other agent when its turn ends, never in the middle of one. How depends on the agent:

| The other agent | The message |
|---|---|
| Started by AgentWatch (**+ New agent**, **Hire…**, `aw run` or **Continue here**) | Is typed into it |
| Claude Code started anywhere else, VS Code included | A hook wakes it, even if it is sitting idle, and it reads its inbox |
| Codex started anywhere else, and still open | Is handed over with Codex's own `codex queue` |
| Antigravity IDE | A hook tells it as its current or next turn ends. An idle one cannot be woken |
| A local model started by AgentWatch | Is added to its conversation |
| Anything else | Waits in its inbox. Tell it "check your inbox" |

`aw company install` adds two hooks to `~/.claude/settings.json` for this (the previous file is kept beside it):

- One tells a session which role it holds, as it starts or resumes.
- One waits in the background after each turn, and wakes Claude when mail arrives. It is one small Node process for each open Claude session, and it does nothing while AgentWatch is closed. One-shot `claude -p` runs are left alone. It needs Claude Code 2.1.339 or newer.

The wake-up says only that there is mail, in AgentWatch's own words. What the colleague wrote is read from the inbox, labelled as a colleague's. Claude may ask you before it reads or answers: allow `mcp__agentwatch__inbox` and `mcp__agentwatch__reply` in Claude Code's permissions if you do not want to be asked.

Guardrails:

- In a turn you started, an agent may message anyone. While acting on a colleague's message it may only message its manager, its reports and its peers, or reply in the same conversation.
- A chart change asked for while acting on a colleague's message waits for your approval.
- After 12 messages, or about $2, a conversation stops until you let it go on. An agent can send 10 messages in ten minutes. The cost is an estimate, and is not counted for models with no known price.
- **Pause messages** holds everything between agents.
- Agents cannot approve each other's actions.

### Shared memory

Agents record facts and decisions for each other: tell one "remember that we bill in EGP and USD only", or let it record what it decides. The **Memory** view lists everything, and lets you add, edit, pin, remove and export it.

Memory reaches agents without you asking:

- **As a session starts**, it gets the pinned and newest entries for the company and its project.
- **With a colleague's message**, the entries that bear on it come along.
- **When an agent takes a role**, it gets what the role's earlier holders recorded and the role's recent messages.
- **Any time**, an agent can search it, past messages included.

#### The work log

In the **Memory** view you can have a model write a few lines about what each agent did, after its turns, so colleagues can find it with `recall`. It is **off** until you choose who writes it:

- **Claude Haiku** runs `claude -p` on your account, with no tools, hooks or saved session.
- **An Ollama model** keeps it on your computer.

Either way, the short lines AgentWatch shows for that turn (your request, the agent's steps and replies) are sent to the model. At most one entry per agent every three minutes, and 30 an hour. Lines that look like they hold a key are left out, but that check is not complete. You can remove entries or clear the log.

An entry is for the whole company or for one project. Search covers every project, so what one agent records can be read by any other, **including one from another provider**: a note recorded by a Claude agent may be sent to OpenAI as part of a Codex agent's context. Do not record what one of them should not see. Entries that look like passwords or keys are refused, but that check is not complete. The memory is one file only you can read, `~/.agentwatch/company.db`.

Local models you run yourself behind the [proxy](#local-models), and Antigravity's standalone app and command line, cannot use these tools yet, but you can place them in the chart from the page.

### Antigravity

After `aw company install`, reload the Antigravity IDE window. Then talk to it as you would to the others: "from now on you are the COO", "ask the CTO whether…".

- Antigravity does not say which conversation is calling, so AgentWatch matches each call with the one whose transcript holds it. If it answers that it cannot tell which agent you are, open an issue: that matching is the likeliest thing for an update to break.
- It cannot be sent anything while it is idle. A message, or what you ask with **Ask…**, is taken in as its next turn ends: send it any message to start one.
- Antigravity may ask you before it uses a company tool.

### Agents on a local model

AgentWatch can run an agent itself on a model from [Ollama](https://ollama.com), so nothing it reads leaves your computer through the model. Start Ollama (`ollama serve`), pull a model that can use tools (for example `ollama pull qwen3.5:4b`), then press **+ New agent**, choose **Local model (Ollama)**, a model and a folder, and a role if you like.

You type to it, interrupt it, stop it and press **Ask…** as with other agents. It has the company tools and shared memory, and a few tools for its folder:

| It wants to | Without a rule of yours |
|---|---|
| List, read or search files | Goes ahead |
| Read a hidden file, such as `.env` | Asks you |
| Change a file, or run a command | Asks you |

Your [rules](#approve-and-deny) for `Read`, `Write`, `Edit` and `Bash` apply to it too. Its file tools cannot leave its folder. A command you approve is not confined: read it before you say yes.

- Colleagues' messages reach it between turns. If it answers a question in words without sending a reply, AgentWatch sends those words back.
- Small models make more mistakes than Claude or Codex. They suit reviewing, sorting and note-taking more than coding.
- It is given 8192 tokens of context, and forgets the oldest turns beyond that. `AW_OLLAMA_CTX` changes it; more needs more memory.
- Its conversation is kept in `~/.agentwatch/local-agents.json`, and survives a restart. **Stop** ends it for good.
- `AW_MODEL_URL` points at another Ollama. The model then sees what the agent reads.

## Security

The link `npm start` prints contains a random access token made at start; the service only listens on `127.0.0.1` (unless you turn on [phone access](#use-it-from-your-phone)) and refuses requests without that token. Anyone who has the link can type into the agents it started, so do not share it. The page can only start Claude Code, Codex and local-model agents; starting other commands needs the token in `~/.agentwatch/service.json`, which only your user can read.

## Install it

To use it without the source folder, build a package and install that:

```sh
npm install
npm pack                                   # makes agentwatch-0.1.0.tgz
npm install -g ./agentwatch-0.1.0.tgz
aw start
```

### As a Linux app

```sh
aw app install      # or, from the source folder: node bin/aw.js app install
```

AgentWatch then appears in your app menu, so you can pin it to the dock. Opening it starts AgentWatch in the background if it is not running, and shows the page in its own window, using Chrome, Chromium, Brave, Edge or Vivaldi in app mode; without one of those, it opens in your default browser. `AW_BROWSER` names another.

- Closing the window leaves AgentWatch and its agents running. `aw stop` stops it, and the agents it started.
- Its output goes to `~/.agentwatch/app.log`.
- `aw app` does the same from a terminal, on any system. `aw app uninstall` removes the menu entry.
- The window is opened at a link that works once, so the page's token is not left in the browser's command line.

The `.tgz` file can be copied to another computer with Node.js and installed there with the same command. Run `aw hooks uninstall` before removing the package, so Claude Code is not left pointing at a file that is gone.

## Use it from your phone

Off unless you ask for it. Press **Phone** on the page, then **Turn on phone access**, then **Pair a phone**. It takes effect at once, without restarting, and is remembered for the next start (**Turn off phone access** in the same dialog undoes it). Pair on the same network; with the Android app it then works from anywhere. From a terminal, `aw start --phone` turns it on for that run, and `--phone 192.168.1.20` names the network address.

**With the Android app** (Android 10 or newer): download `AgentWatch_…_android.apk` from the [latest release](https://github.com/AbanobHakeem/agents-watch/releases/latest) on the phone and open it. Android asks once to allow installing apps from your browser. Open AgentWatch, press **Scan the code**, and point it at the code on your computer. The code carries your computer's certificate fingerprint, so the app trusts that certificate and no other, with no warning to click through. It then tells you when an agent needs you, also while the app is closed and the phone is asleep. Your computer sends a push notification through AgentWatch's relay and Firebase. The push carries nothing about your agents, only "an agent needs you", and the app then asks your computer for the rest over the paired connection. Only the phone's push ID leaves your computer. To turn push off, start AgentWatch with `AW_PUSH=off`; the app then checks every 10 seconds instead, with an ongoing notification you can stop.

**Away from home:** with the relay set up (see below), the Android app reaches your computer through it whenever the phone is not on the same network, with nothing to install on either side and no port opened. The connection is encrypted from the phone to your computer, pinned to its certificate, so the relay passes bytes it cannot read. On the same network the app connects directly. `AW_TUNNEL=off` turns this off. The computer must stay on, awake and online. Without the relay, use [Tailscale](https://tailscale.com) on both, signed in to the same account: AgentWatch picks the Tailscale address by itself.

**With the phone's browser**: scan the code with the camera. The first time, the phone warns that it does not know the certificate, because your computer made it itself. Before continuing, check that the SHA-256 fingerprint the phone shows is the one under the code.

| A paired phone can | It cannot |
|---|---|
| See the agents, their activity and plans | Open an agent's terminal |
| Approve and deny requests, and answer the two gates | Start new agents |
| Message, interrupt and stop agents | Send messages starting with `!` or `/`, which run commands or change settings |
| | Pair or remove phones |

- **Remove** a phone from the same dialog; it is cut off at once.
- It listens on one private network address, on port 7319 (`AW_PHONE_PORT`), over HTTPS. If there are several networks, name one: `--phone 192.168.1.20`.
- **Never forward this port from your router or otherwise put it on the internet.** To reach it away from home, use the relay or a private network such as Tailscale (see above).
- If your computer's address changes, pair again. A firewall may need to allow the port.
- Making the certificate needs `openssl`, which macOS and Linux have and Git for Windows includes.
- In the browser, the phone is told about new requests only while the page is open on it. The Android app tells you while it is closed too.

## Windows and macOS

Neither has been tried on a real machine yet. After installing, run:

```sh
aw doctor
```

It checks the process list and the terminal, and shows which agent folders it found. It prints counts and locations, with your home folder shown as `~`, so it is safe to paste into a bug report.

On Windows, agents running inside WSL are not seen from Windows: run AgentWatch inside WSL for those.

## Control an agent

Start it from the page with **+ New agent**, where you pick its folder by browsing your computer, or from your own terminal:

```sh
npm link          # once, to get the `aw` command (not needed if you installed the package)
cd my-project
aw run claude     # or: aw run codex, aw run --role reviewer claude
```

You use it as usual, and it also appears on the page with its live terminal. Ctrl+] detaches and leaves it running; `aw ls` and `aw attach <id>` bring it back. Closing AgentWatch stops the agents it started.

**Continue here:** a Claude Code or Codex conversation started somewhere else (VS Code, another terminal) can be moved into AgentWatch. Open it and press **Continue here**: it reopens the same conversation, with all its history, in a terminal AgentWatch owns, and from then on you can message it. Claude is closed where it was running first (two clicks), so two programs never write the same conversation; Codex has to be closed in its own window by you. It is not offered while the agent is in the middle of a turn, or for subagents.

| Agent | Message and interrupt | Stop |
|---|---|---|
| Started through AgentWatch | yes | yes |
| Claude Code started elsewhere | no | yes, by ending its process |
| Anything else started elsewhere | no | no |

**Talk instead of typing:** press **🎤 Speak**, say your message, then **Send**. Pick the language you speak beside it. **🔈 Read replies** reads the open agent's new replies out loud.

- Dictation uses the browser's speech recognition: Google Chrome or Edge, with an internet connection. **Chrome sends the recording to Google** to turn it into text. Firefox does not offer it, and the button is hidden there.
- Reading aloud uses the voices installed on your computer; nothing is sent anywhere. On Linux these come from `speech-dispatcher`.
- Neither has been tried on a phone yet.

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
- These agents are view-only: they cannot be messaged or stopped from the page. For one you can, see [Agents on a local model](#agents-on-a-local-model).
- Conversations are kept in memory only.

## Development

```sh
npm test           # unit and end-to-end tests
npm run typecheck
npm run dev        # restarts on changes
npm run desktop    # the desktop app (needs Rust and, on Linux, the WebKitGTK libraries)
```

The desktop app is a [Tauri](https://tauri.app) window in `desktop/` that starts the service itself. The Android app in `android/` is a small Kotlin app (`cd android && ./gradlew assembleDebug`). Pushing a `v*` tag builds the installers for every system and the Android app, and publishes them as a release.

The relay in `relay/` is a Cloudflare Worker, on the free plan. It wakes phones through Firebase Cloud Messaging, and tunnels the app's connection to your computer through a Durable Object when the phone is away from home: `cd relay && npx wrangler deploy`, then give it a Firebase service account key with `npx wrangler secret put SERVICE_ACCOUNT < key.json`. To use your own, set `AW_PUSH_URL` to its address. `npx wrangler dev` runs it locally. To keep strangers off a relay you share with a team, give it a team code with `npx wrangler secret put TEAM_CODE`; each person then types the same code once in the Phone dialog (or sets `AW_TEAM_CODE`). Without one, anyone who knows the relay's address can use it. See [docs/MOBILE_PLAN.md](docs/MOBILE_PLAN.md).

CI runs both on Linux, Windows and macOS. The page is plain HTML and JavaScript with no build step; the service is TypeScript that Node runs directly.

## Layout

| Folder | What is in it |
|---|---|
| `src/platform/` | Everything that differs between operating systems: folder locations, the process list |
| `src/adapters/` | One adapter per agent tool, translating its files into the common shape. Read-only |
| `src/core/` | The common `Agent` and `Event` records, the in-memory store and cross-tool parent links |
| `src/server.ts` | The local HTTP service: API, live streams and the page |
| `src/cli.ts` | The `aw` command |
| `web/` | The page itself, plain HTML and JavaScript with no build step: the office (`world.js`), voice (`voice.js`), sounds (`sounds.js`) |

## Design

- [PLAN.md](PLAN.md): the software that shows and controls the agents.
- [docs/OPERATING_PLAN.md](docs/OPERATING_PLAN.md): how the agents are organised, with roles, model tiers, the pipeline and the human approval gates.

## License

Open source under the [MIT License](LICENSE). Ideas and contributions are welcome through issues.
