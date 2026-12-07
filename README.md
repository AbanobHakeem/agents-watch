# The AI Side

One live view of every AI agent you are running: what each one is doing, how they relate to each other, and a simple window to message them, approve their actions or stop them.

- **Across vendors at once:** Claude Code, Codex, Antigravity and local models.
- **Cross-platform:** Linux, Windows and macOS, with the phone as a remote control.

**Status: phase 1 of the [build order](PLAN.md#build-order).** It lists live Claude Code sessions in the browser: status, project, title, model, last action and context size, updated as they work. Codex and the other tools come next.

## Run it

Needs Node.js 22.18 or newer.

```sh
npm install
npm start
```

Open the link it prints. The link contains a random access token made at start; the service only listens on `127.0.0.1` and refuses requests without that token.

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
| `src/core/` | The common `Agent` and `Event` records and the in-memory store |
| `src/server.ts` | The local HTTP service: API, live stream and the page |
| `web/` | The page itself, plain HTML and JavaScript with no build step |

## Design

- [PLAN.md](PLAN.md): the software that shows and controls the agents.
- [docs/OPERATING_PLAN.md](docs/OPERATING_PLAN.md): how the agents are organised, with roles, model tiers, the pipeline and the human approval gates.

Open source under the [MIT License](LICENSE). Ideas and contributions are welcome through issues.
