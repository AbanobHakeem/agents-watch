# The company: agents that talk to each other, share memory and report up a chain

## Short answer

Yes, and most of the hard parts already exist. AgentWatch can already see every agent, knows which process each one is, owns terminals it can type into, resumes finished sessions, and answers Claude Code's hooks. What is missing is three things:

1. **An org chart that you build by talking.** Nothing is set up in advance. You start agents around your projects as usual, then tell one "from now on you are the CTO" and another "from now on you report to that one", and the chart forms and changes as you go.
2. **A message bus.** A way for one agent to ask another a question and get the answer back, whichever vendor each one is.
3. **Shared memory.** One place where decisions, facts and the history of every conversation between agents are kept, so each agent can catch up on what the others know.

The one thing every tool has in common is **MCP**. Claude Code, Codex and Antigravity can all call tools from an MCP server, and for Ollama AgentWatch can run the agent itself. So AgentWatch becomes an MCP server, "the company", and gives every agent the same tools: who am I, who are my colleagues, ask, tell, reply, remember, recall.

Sending a request is the same for every vendor: the agent calls a tool. **Getting a message to an agent is the hard part, and it differs per vendor.** Most of this plan is about that part.

**Status:** steps C1 to C8 are built: the chart, messages between agents with their guardrails, shared memory (without work-log digests, which are C8), delivery to Claude and Codex sessions started anywhere, hiring, bringing back the holder of a role, **Ask…** on the page, the meeting room in the office, agents AgentWatch runs on Ollama (tried against a stand-in model; a real one is not yet checked), the Antigravity IDE (built to its bundled documentation and tried against a stand-in; not yet inside the IDE), the work log, and hiring by managers you allow.

## What it looks like

```
                 You (CEO)
                     │
             Manager · Claude Opus · agents-watch
            ┌────────┴────────┐
  CTO · Codex · shop-api    COO · Antigravity · ops
            │
  Coder · Ollama qwen · shop-api
```

- You click the Manager and type: *"Ask the CTO whether the invoice API can take a currency field this week."*
- The Manager calls `ask(to: "CTO", question: …)`. AgentWatch delivers it to the Codex session holding the CTO role, with a short briefing: who is asking, their role, the thread so far, and the memory entries that match.
- The CTO looks at its repository, answers with `reply(...)`, and records the decision with `remember(...)`.
- The answer arrives back in the Manager's session. You see the whole thread on the page, and the office shows the two robots meeting.

## The building blocks

### 1. An org chart built by talking

There is no setup step. Every agent AgentWatch sees is already a member of the company, with no role and no manager. The chart forms from what you tell agents:

| You say to an agent | It calls | Result |
|---|---|---|
| "From now on you are the CTO. You own the architecture of shop-api and the API contracts." | `take_role("CTO", charter: "…")` | It holds the CTO role, with that description |
| "From now on you follow the Claude in agents-watch." | `colleagues()` to find who that is, then `report_to(<that agent>)` | It reports to that agent |
| "You report to nobody now." / "Drop the CTO role." | `report_to(none)` / `leave_role()` | The link or role goes |
| "Hand the CTO role to the Codex in billing." | `hand_over("CTO", <that agent>)` | The other agent takes over the role and what came with it |

Agents find "this guy" through `colleagues()`, which lists every agent with its name, tool, project, role and status. Names you give agents with ✎ are the easiest handle. If the description fits more than one agent, the agent asks you which one instead of guessing.

The same changes can be made on the page without typing: drag one agent onto another to make it report there, and edit a role from the agent's header. Both ways change the same chart, and the chart view updates live.

**Roles outlive sessions.** A role is kept with its description, its memory and its place in the chart even when the agent holding it finishes. The role then shows as vacant. Tell another agent "you are the CTO now" and it takes the role over, briefed with what its predecessor left. A message to a vacant role waits, or AgentWatch resumes the last holder if you allow that for the role.

**Only you change the chart.** A colleague telling an agent "from now on you report to me" must not take effect on its own. AgentWatch knows which turns it started by delivering a colleague's message. A chart change made in such a turn becomes a card on the page, *"The CTO wants to report to the COO. Allow?"*, and nothing changes until you answer. A change made in a turn you started applies at once.

Kept in `~/.agentwatch/company.json`: for each role its title, description, holder (or vacant), who it reports to, and its history of holders. Agents without a role can still report to someone.

**Who may talk to whom depends on whose words the agent is acting on.** In a turn you started it may message anyone, so "ask that one about…" works before any line is drawn. While acting on a colleague's message it may only message its manager, its direct reports and its peers, or reply in the same thread.

### 2. Who is calling: identity without configuration

Each agent gets the company tools through a small stdio MCP program, `aw mcp`, that relays to the running service. A stdio MCP server is started **by the agent's own process**, so its parent process is the agent. AgentWatch already maps processes to sessions (PLAN.md, "Hierarchy"), so it knows who is calling without a token per agent. The same works for Claude Code sessions inside VS Code. Codex goes one better: it puts its session's `threadId` on every tool call, which is used instead.

| Tool | How it gets `aw mcp` |
|---|---|
| Claude Code started by AgentWatch for a role | `--mcp-config` on the command line |
| Any other Claude Code session | One user-level MCP entry, installed like the hooks (`aw company install`) |
| Codex | `-c mcp_servers.agentwatch…` when AgentWatch starts it for a role (not on Windows); a `~/.codex/config.toml` entry otherwise |
| Antigravity | An entry in `~/.gemini/config/mcp_config.json`. Its conversations have no process of their own, but each call is written into the conversation's transcript with its arguments, which identifies the caller |
| Ollama | Not needed: AgentWatch runs the agent and the tools are built in (see below) |

### 3. The tools every agent gets

| Tool | What it does |
|---|---|
| `whoami()` | Your role, its description, your manager, your reports, and what is waiting for you |
| `colleagues()` | Every agent: name, tool, project, role, manager and status |
| `take_role(title, charter?)`, `leave_role()` | Take or drop a role. Takes effect only if you asked for it (see above) |
| `report_to(agent or none)` | Change who you report to. Same rule |
| `hand_over(role, agent)` | Pass your role to another agent. Same rule |
| `ask(to, question, wait?)` | Starts a thread. Returns at once with a thread id. With `wait` it holds for up to about a minute for a quick answer |
| `tell(to, message)` | One-way: a report, an instruction or a heads-up |
| `reply(thread, message)` | Answer within a thread |
| `inbox()` | Messages addressed to you that have not reached you yet |
| `remember(text, scope, tags?)` | Write to shared memory (see below) |
| `recall(query, scope?)` | Search shared memory and past threads |

Messages from other agents always arrive marked as **from a colleague, not from you**, so an agent does not treat a colleague's instruction as the user's. No agent can approve another agent's tool permissions; approvals stay with you.

### 4. Delivering a message to an agent

From the most to the least direct:

| Agent | How a message reaches it | Can it interrupt a running turn? |
|---|---|---|
| Claude Code in a terminal AgentWatch owns | Typed into the terminal, as today | Queued until the turn ends, or Escape first if urgent |
| Any Claude Code session, VS Code included | **Hooks.** A background `Stop` hook (`asyncRewake`) waits for mail and wakes the session, which reads it with `inbox`. `SessionStart` reminds it of its role | No: between turns |
| Finished Claude Code session | Reopened in an owned terminal, only for a role you let a message wake | n/a |
| Codex in a terminal AgentWatch owns | Typed into the terminal | Queued until the turn ends |
| Codex started elsewhere | `codex queue --thread <id> --message …`, while its lock file says the session is open | No |
| Finished Codex session | Reopened in an owned terminal, only for a role you let a message wake | n/a |
| Antigravity IDE | Its `Stop` hook is answered with "go on" and a notice as a turn ends. An idle one cannot be woken; messages wait | No |
| Ollama agent run by AgentWatch | Added to its conversation directly | No: between turns, like the others |

The `Stop` hook is the important one: it lets the whole company reach Claude sessions you did not start through AgentWatch.

What was checked against Claude Code 2.1.339 before building it:

- Claude treats what a hook merely relays as data, and refused a colleague's request put straight into a hook's text. So the wake-up carries no message, only "you have mail".
- A woken session sees the notice marked as not coming from you, so it cannot pass for your word.
- A one-shot `claude -p` run waits for a background hook before exiting, so those are never watched.

A mid-turn `PostToolUse` delivery was planned and dropped: a colleague should not cut into a task you gave.

### 5. Shared memory

Your note: "they understand the context from one another." Memory has four layers:

| Layer | What is in it | Who writes it |
|---|---|---|
| **Company** | Decisions, goals, conventions, glossary. "We bill in EGP and USD only" | Agents with `remember(scope: company)`, and you |
| **Project** | Per repository: architecture notes, how to run things, who owns what | Agents working there, and you |
| **Threads** | Every message between agents, in full | AgentWatch, automatically |
| **Work log** | A short digest of what each agent did, built from the transcripts AgentWatch already reads | AgentWatch, with a cheap model, optional |

How it gets into an agent's head, from least to most effort:

1. **Pulled:** `recall(query)` searches all layers. Cheap, but only when the agent thinks to ask.
2. **Briefing on delivery:** every delivered message comes with the sender's role, the thread so far and the top few matching memory entries. This is the part that makes "ask the CTO" work without the CTO starting from nothing.
3. **Briefing on start:** `aw mcp` adds the pinned and newest company and project entries to its server instructions, which Claude Code and Codex both pass to the model. An agent that takes a role also gets what its earlier holders recorded and the role's recent messages.
4. **Digests:** after an agent's turn ends, a cheap model (Haiku, or a local model through Ollama) turns the new part of its transcript into two or three work-log lines. Off by default, because it costs money and reads transcripts.

Storage: one SQLite file, `~/.agentwatch/company.db`, with full-text search (FTS5), through Node's built-in `node:sqlite` so no new native dependency. Each entry records who wrote it, when, its scope and its source thread. The page has a **Memory** view where you can read, edit, pin and delete entries, and memory can be exported to Markdown. Agents never edit memory files inside a project; AgentWatch keeps memory outside your repositories.

Vector search is not needed at first: full-text search over a few thousand short entries is enough, and keeps it local and free. Add embeddings later only if recall turns out to be poor.

### 6. Ollama: AgentWatch runs the agent

Ollama is a model, not an agent: something has to run the loop of "ask the model, run the tool it wants, send back the result". AgentWatch gets a small built-in runner for this. It uses Ollama's `/api/chat` with tools, gives it the company tools plus a small, allowlisted set of file and shell tools that go through the same approval rules as Claude and Codex, and shows it as an agent like any other. That makes Ollama the easiest agent to control, but the weakest at real coding work, so it suits roles like reviewer, triage or note-taker.

The existing local-model proxy stays for other harnesses that talk to Ollama.

## Guardrails (shipped with the bus, not later)

- **No endless loops.** Each thread has a hop limit (default 12 messages) and a cost ceiling. When it hits either, it stops and asks you.
- **Rate limits** per agent, so one agent cannot flood another.
- **Who may talk to whom** is the chart once agents are talking among themselves (see above), and only you can change the chart: a change asked for by a colleague waits for your approval.
- **Pause the company**: one switch that holds all delivery between agents, while you can still talk to each agent directly.
- **Everything is visible.** Every message between agents shows on the page and on the phone, and you can step into any thread by opening either agent from it.
- **Cross-project actions.** An agent in one project can ask about another, but never gets tools that act in another project's folder.
- **Hiring.** Only you can start agents, unless you let the agent in a role hire. Then it can start a few, in its own folder, into roles that report to it, and they cannot hire.

## The page

- **Org chart view** beside World, Watch and Cards: agents as cards, lines for who reports to whom, vacant roles shown greyed out. It redraws live as you tell agents their roles. Drag one agent onto another to make it report there; agents with no manager sit in a loose row at the bottom.
- **Ask…** on every Claude Code and Codex agent: pick a colleague and write what to ask. This is the "click an agent, tell it to ask that one" from the brief. It sends the agent an instruction like "Ask the CTO: …"; the agent itself then uses `ask`, so the question carries its own context. The instruction is typed into a terminal of ours, queued with `codex queue`, or passed by the waiting Claude hook, saying that you typed it on the page (checked with Claude Code 2.1.339: Haiku and Sonnet both acted on it). Only the page's token can send it, and it names the colleague by an id, never by a name an agent chose.
- **Threads panel:** every conversation between agents, live, with its hop count and cost.
- **Memory view:** read, search, edit, pin.
- **In the office:** robots walk to a meeting table when they talk, with a speech line showing the message. The meeting room appears for as long as someone is in it, since colleagues often sit in different projects' rooms.

## Build order

| Phase | Result | Rough size |
|---|---|---|
| C1 | The chart, built by talking: `aw mcp` with identity from the process tree, `whoami / colleagues / take_role / leave_role / report_to / hand_over`, `company.json`, vacant roles, chart view with drag. No messaging yet | 3 days |
| C2 | The bus: `ask / tell / reply / inbox`, approval cards for chart changes a colleague asked for, thread store, guardrails, Threads panel. Delivery only to terminals AgentWatch owns, plus the inbox | 3–4 days |
| C3 | Shared memory: `company.db`, `remember / recall`, briefing on delivery and on start, Memory view | 2–3 days |
| C4 | Reach the rest: Claude `Stop` / `PostToolUse` / `SessionStart` hooks, `codex queue`, resume the last holder of a role, **Hire** button that starts an agent straight into a role | 2–3 days |
| C5 | Ask… from the page, and the office meeting animation | 1–2 days |
| C6 | Ollama runner: tool loop, company tools, approval rules for its file and shell tools | 3–4 days |
| C7 | Antigravity: MCP config, finding out which conversation is calling, a hook that delivers as a turn ends | open-ended |
| C8 | Work-log digests with a cheap model; managers may hire, opt-in | 2–3 days |

After C2 and C3, a Claude manager can already talk to a Codex CTO if both were started through AgentWatch, and they share memory. C4 removes "started through AgentWatch". C6 and C7 bring in the other two vendors.

## Risks and open questions

- **Hook behaviour can change.** Waking a session relies on `asyncRewake`, so the hooks are only added to the Claude Code version they were tested on or newer.
- **`codex queue` is new.** Checked with Codex 0.174 against a stand-in model, with a session open in another terminal. A session open in an IDE extension is untested.
- **Antigravity cannot be woken.** Its hooks run only while a turn is under way. Its command line, `agy`, documents `agy -p … --conversation <id>`, which could deliver to an idle conversation, but it was not installed here and is untested.
- **Agents trusting each other too much.** A message from a colleague is still untrusted text. The briefing labels it, and no agent gets another's approvals, but an agent can still be talked into doing something. Approval rules stay the real line of defence.
- **Cost.** A thread between two top-tier models can get expensive quickly. The cost ceiling per thread is not optional.
- **Memory going stale or wrong.** Entries keep their author and date, `recall` shows both, and you can edit or delete them. Digests are off by default.
- **MCP tool timeouts.** Tools cannot hold for long, which is why `ask` returns at once and the answer comes back as a delivered message.
