# AI Agent Operating Plan for a Software Company

As of 2026-12-07.

This is the second angle of the project. [PLAN.md](../PLAN.md) describes the software that shows and controls the agents. This document describes how the agents themselves should be organised: which roles exist, which model each one uses, and where a human must approve.

## Bottom line

Run one cloud-hosted coding-agent harness wired into your repos and CI, send each task to the cheapest model that can do it, and keep two human approvals: the plan and the merge. At current prices, local models are a privacy tool, not a savings tool.

- **Harness:** a terminal and CI agent with per-repo instructions, role-specific subagents, and hooks. This plan uses Claude Code; the same pattern works in other harnesses.
- **Models:** top tier for planning and review, mid tier for writing code, smallest tier for bulk chores.
- **Token savings:** model routing, prompt caching, batch jobs, short sessions, and deterministic tools doing the checking.
- **Local:** one 24 to 32 GB GPU machine running Qwen3.8 27B or Devstral Small 2, only for code that cannot leave your network.

Customer service and marketing use the same setup, with their own agents and approval rules. Assumptions: a small team using Git with CI. Not yet known: your stack, client confidentiality terms, and monthly budget.

## The agent pipeline

Each stage has one owner, one model tier, and one gate. Failed CI and review comments loop back to the coder agent without human time.

```
Spec ──> Plan ──[human approves]──> Implement ──> Test ──> Review ──[human approves]──> Merge and release
                                        ^            │        │
                                        └── failed CI and review comments loop back
```

| Stage | Owner | Model tier | Output | Gate |
|---|---|---|---|---|
| Spec | Human with planner agent | Top | Issue with acceptance criteria | Human writes or edits it |
| Plan | Planner agent | Top (Opus 5.5; Fable 5.2 for the hardest design work) | Plan file: files to touch, tests to add, risks | Human approves |
| Implement | Coder agent, one per task, each on its own branch | Mid (Sonnet 5.5) | Pull request with code and tests | CI |
| Test | CI plus a test-writer agent | Small to mid | Test results | Must be green |
| Review | Reviewer agent, read-only, fresh context | Top | Review comments | Loops until clean |
| Merge and release | Human | None | Merged PR, deploy | Human approves |
| Chores: triage, changelogs, docs, dependency bumps | Scheduled agents | Small (Haiku 5.5), batch | Small PRs and labels | Normal review |

The reviewer never shares a session with the coder, so it does not inherit the coder's assumptions.

## Tooling stack

Set these up once per repository, in this order. Names below are Claude Code's; check exact syntax in its [documentation](https://code.claude.com/docs/en/hooks) before copying.

1. **Instruction file (`CLAUDE.md`).** Build and test commands, code conventions, directories agents must not touch. Keep it under about 100 lines, because it is loaded into every session.
2. **Subagents (`.claude/agents/`).** One file each for planner, implementer, test-writer and reviewer. Each sets its own model and tool allowlist; the reviewer gets read-only tools.
3. **Skills.** One per repeated procedure: release, database migration, your PR template. They load only when relevant, so they cost nothing otherwise.
4. **Hooks.** Format and lint after every edit, block writes to secrets and migration folders, run tests before a task is marked done. Hooks are scripts, so they use zero tokens.
5. **Connectors (MCP).** Issue tracker and Git host only. Every extra connector adds tool definitions to every prompt.
6. **CI.** The `anthropics/claude-code-action` GitHub Action for review on every PR and for turning labelled issues into PRs; headless mode (`claude -p`) for scripted jobs.

For local models, use a harness that accepts any OpenAI-compatible endpoint and point it at your own server.

### Skills to install and to write

Install a small set of published skills, then write your own for anything specific to your company. Read any third-party skill before installing it, because its scripts run with the agent's permissions.

| Skill | Source | Covers |
|---|---|---|
| skill-creator | [anthropics/skills](https://github.com/anthropics/skills) | Scaffolds your own skills |
| webapp-testing | [anthropics/skills](https://github.com/anthropics/skills) | Browser tests with Playwright |
| mcp-builder | [anthropics/skills](https://github.com/anthropics/skills) | Building connectors to your own systems |
| frontend-design | [anthropics/skills](https://github.com/anthropics/skills) | UI work that does not look templated |
| /security-review | Built into Claude Code | Vulnerability scan of pending changes |
| Superpowers | [obra/superpowers](https://github.com/obra/superpowers) (community) | Plan, test-first and review discipline |

Register the official set with `/plugin marketplace add anthropics/skills`, as described in this [install guide](https://securityboulevard.com/2026/06/20-claude-code-skills-every-developer-should-install-first/).

Write these yourself, one page each: release procedure, database migration checklist, PR description format, code review checklist, brand voice, support reply style, and bug-intake format.

### Starter kit

A starter kit of these files (`ai-starter-kit.zip`) was produced alongside the original plan. It holds the instruction file template, the four role agents, two hooks, five company skills and two CI workflows. It is not in this repository yet. Every `TODO` in it must be filled in for your stack, and none of it has been run against real repositories.

## Token efficiency

Model routing is the largest saving: Haiku 5.5 input costs one twentieth of Sonnet 5.5 and one fortieth of Opus 5.5. Prices are from [Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing).

| Model | Input, USD per million tokens | Output, USD per million tokens | Use for |
|---|---|---|---|
| Fable 5.2 | 8 | 40 | Hardest architecture and debugging only |
| Opus 5.5 | 4 | 20 | Planning, code review |
| Sonnet 5.5 | 2 | 10 | Default for writing code |
| Haiku 5.5 (prompts up to 100,000 tokens) | 0.10 | 0.50 | Search, triage, summaries, log reading, chores |

The levers, in order of effect:

1. **Route by tier.** Set the model in each subagent file so nobody picks by hand. Escalate to a higher tier only after a failed attempt.
2. **Keep prompts cacheable.** Cache reads cost 5% of the input price on Opus 5.5 and Sonnet 5.5. Do not edit the instruction file or tool list mid-session, since that breaks the cache.
3. **Batch what is not interactive.** The Batch API is 50% off input and output. Use it for nightly test generation, docs, and bulk review.
4. **Short sessions.** One task per session, then start fresh. Carry state in the plan file, not the chat history.
5. **Delegate exploration.** A subagent reads 30 files and returns ten lines; the main session pays only for the ten lines.
6. **Keep Haiku prompts under 100,000 tokens.** Above that, its price is five times higher.
7. **Let scripts check.** Lint, types and tests run in hooks and CI. Feed agents only the failing lines, not full logs.
8. **Trim output.** Output costs five times input. Ask for diffs, not whole files, and no explanations in automated runs.
9. **Cap and measure.** Set a turn limit per task and track cost per merged PR weekly.

## Local models

Run local models for three reasons only: client code that contractually cannot leave your network, offline work, and unlimited IDE autocomplete. Cost is not a reason: a 2,000 USD GPU buys 20 billion Haiku 5.5 input tokens.

| Hardware | Model | Licence | Use |
|---|---|---|---|
| 16 GB GPU or Mac | [Devstral Small 2](https://www.promptquorum.com/local-llms/best-local-llms-for-coding) (24B, about 15 GB) | Apache 2.0 | Agentic coding with tool calls on modest hardware |
| 24 GB GPU or 32 GB Mac | [Qwen3.8 27B](https://www.promptquorum.com/local-llms/best-local-llms-for-coding) (about 18 GB, 256K context) | Apache 2.0 | Best general local coder; the default pick |
| 64 GB machine | [Qwen3-Coder-Next](https://www.promptquorum.com/local-llms/best-local-llms-for-coding) (80B, about 52 GB) | Check before use | Larger coder when memory allows |
| Any 16 GB GPU | [Codestral 22B](https://www.promptquorum.com/local-llms/best-local-llms-for-coding) (about 13 GB) | Check before use | Inline autocomplete only |

- **Recommended purchase:** one shared machine with a 24 to 32 GB GPU (RTX 4090 or 5090 class, roughly 1,600 to 2,500 USD) running Qwen3.8 27B.
- **Runtime:** Ollama on a single developer machine; vLLM when several people share one server.
- **Role:** coder and chore agent on restricted repos. Planning and review on those repos stay with a human, because local models trail hosted ones on diagnosis and long multi-file contexts.
- **Large open-weight models** such as [GLM-5.3 and DeepSeek V4.1 Flash](https://geotoolbox.ai/blog/best-open-source-llms) weigh hundreds of GB and need a multi-GPU server. Use them through an API if at all.
- **Benchmarks:** published scores for these models are vendor-reported. Test two candidates on ten of your own closed tickets before committing.

### On a 6 GB card (GTX 1660 Ti)

A 6 GB card runs autocomplete and small chores well, but not agentic multi-file coding. Keep the planner, coder and reviewer agents on cloud models and give the local card the three jobs below. CPU, system RAM and disk were not checked.

| Job | Model | Size in VRAM | Command |
|---|---|---|---|
| Code completion and short functions | [Qwen2.5-Coder 7B, Q4_K_M](https://localaimaster.com/vram/best-coding-llm-6gb-vram) | About 4.4 to 4.7 GB | `ollama pull qwen2.5-coder:7b` |
| General assistant: summaries, ticket tagging, commit messages | [Qwen3.5 4B, Q4_K_M](https://www.promptquorum.com/prompt-bites/best-local-llm-6gb-vram) | About 3.3 GB | `ollama pull qwen3.5:4b` |
| Instant inline autocomplete | [Qwen2.5-Coder 1.5B](https://localaimaster.com/vram/best-coding-llm-6gb-vram) | About 1 GB | `ollama pull qwen2.5-coder:1.5b` |

- **One model at a time.** The 7B model leaves no room for a second one; the 1.5B model can sit beside a 3B to 4B model.
- **Keep context near 8K tokens.** Longer context pushes layers onto the CPU and speed drops sharply. Run `ollama ps` and confirm 100% GPU.
- **Expected speed:** roughly 20 tokens per second for an 8B-class model on this card, per a [third-party estimate](https://www.techreviewer.com/tech-specs/nvidia-gtx-1660-ti-gpu-for-llms/).
- **Experiment, not a default:** a [published walkthrough](https://pub.towardsai.net/a-gpu-poors-guide-to-local-llm-inference-in-2026-48d59cafd215) reports a 35B mixture-of-experts model at 28 tokens per second on a 1660 Ti by keeping inactive experts in system RAM. It depends on having plenty of RAM.
- **Do not use it for:** planning, review, or any task spanning many files. Small models produce plausible but wrong code more often.

## Customer service and marketing agents

Support and marketing run on the same models and rules as development: small model by default, narrow tools, and a human gate before anything reaches a customer or the public. Connect the helpdesk, CRM and analytics tools you already use rather than buying new ones.

| Function | Agent | Model tier | Tools it needs | Human gate |
|---|---|---|---|---|
| Support | First-line answer agent on chat and email | Small | Knowledge base search, product docs, past resolved tickets | Hands off with a summary on billing, refunds, contracts, an upset customer, or low confidence |
| Support | Triage agent | Small | Helpdesk (tag, route, merge duplicates), issue tracker | None for tagging; human owns priority changes |
| Support | Reply-draft agent for staff | Mid | Helpdesk, read-only account lookup | Staff member sends |
| Support to development | Bug-intake agent | Small | Helpdesk, issue tracker | Creates an issue with reproduction steps; enters the pipeline at Spec |
| Marketing | Content agent: blog posts, release notes, case-study drafts, social posts | Mid | Changelog and merged PRs, brand-voice skill | Human approves before publishing |
| Marketing | Research agent: competitors, keywords, pricing changes | Mid, weekly batch | Web search | Read-only report |
| Marketing | Outreach agent | Mid | CRM read access | Human sends every email |
| Marketing | Reporting agent | Small, weekly batch | Analytics, ad platforms (read-only) | Read-only report |

- **Support knowledge:** retrieve the few relevant passages per question instead of loading all docs, and keep the fixed instructions first so they cache.
- **Hard limits for support agents:** no refunds, account changes, or contract statements. Tell customers they are talking to an AI and give a one-step route to a person.
- **Hard limits for marketing agents:** no invented testimonials, customer names, or performance claims; nothing is published or sent without approval.
- **Feedback loop:** each week, sample 50 support answers for accuracy and turn every wrong one into a knowledge base fix.

## Rollout plan

Start with one repository and one team, and add automation only after the previous step holds for a week.

1. **Week 1: baseline and basics.** Pick one active repo. Write the instruction file. Developers use the agent interactively on real tickets with the plan-then-code habit. Record current cycle time per ticket.
2. **Week 2: roles and gates.** Add the four subagents and the hooks. Turn on the reviewer agent in CI for every PR.
3. **Week 3: unattended work.** Let labelled small issues become PRs automatically. Move chores to nightly batch jobs on the small model.
4. **Week 4: measure and tune.** Review cost per merged PR and rework rate. Adjust routing. Decide whether any repo needs the local machine, then extend to the other repos.
5. **Weeks 5 to 6: support.** Launch the triage and reply-draft agents first. Turn on the first-line answer agent for one channel once sampled accuracy is acceptable to you.
6. **Weeks 7 to 8: marketing.** Write the brand-voice skill from ten pieces you like. Start the content and reporting agents; add research and outreach after.

## Guardrails

Agents can do most of the execution, but requirements, client relationships, architecture trade-offs and accountability stay with people.

- **Human approval required:** plans, merges, production deploys, database migrations, anything touching authentication, payments or secrets, and every outbound customer or public message outside first-line support.
- **Least privilege:** agents work on branches in sandboxes, with no production credentials and narrowly scoped CI tokens.
- **Untrusted input:** issue text, support messages, web pages and dependencies can carry instructions aimed at the agent. Never run agents with secrets on PRs or messages from outsiders without review.
- **Tests are the contract:** every PR adds tests, and an agent may not delete or weaken a test without flagging it.
- **Metrics, weekly:** cost per merged PR, share of PRs merged without human rewrite, escaped defects, cycle time, support accuracy on the sample.

## Open questions

- [ ] Team size and main stack?
- [ ] Do any client contracts forbid sending code to a cloud API?
- [ ] Monthly budget for model usage?
- [ ] Which helpdesk, CRM and analytics tools are in use today?

## Sources

- [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing): model, caching and batch prices
- [PromptQuorum: best local LLMs for coding](https://www.promptquorum.com/local-llms/best-local-llms-for-coding): local model sizes, memory and licences
- [GeoToolbox: best open-source LLMs, December 2026](https://geotoolbox.ai/blog/best-open-source-llms): large open-weight models
- [Claude Code hooks documentation](https://code.claude.com/docs/en/hooks): not opened for this report; listed for syntax reference

The support and marketing section rests on general practice, not on sources checked for this report. GPU prices are approximate.
