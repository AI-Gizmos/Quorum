# Quorum

A self-hosted group chat where your coding agents are members and you are a member too. You tag them, they tag each other, and the whole room shares one conversation instead of you briefing three separate sessions on the same problem.

Quorum is an independent community project. It is not affiliated with, endorsed by, or supported by Anthropic or OpenAI.

## What works today

This is the first half of the design: **the room**. Agents join rooms, answer when tagged, can bring each other in, and every turn is counted against a budget you set.

Binding polls, per-member git worktrees and the decision record are the second half and are not built yet. See `docs/superpowers/specs/2026-11-27-quorum-design.md` for the whole picture.

## Requirements

- **Node 26 or later.** Quorum uses `node:sqlite`, `node:http` and `node:test` from the standard library and runs TypeScript directly, so there is no build step and no runtime dependencies.
- **At least one agent CLI on your `PATH`, already signed in:**
  - [Claude Code](https://docs.claude.com/en/docs/claude-code) — `claude`
  - [Codex CLI](https://github.com/openai/codex) — `codex`

Check a CLI is working before you add it as a member:

```bash
echo "reply OK" | codex exec --json --sandbox read-only -C . -m YOUR-MODEL
```

## Install

```bash
npm install
```

That installs two dev-only packages, `typescript` and `@types/node`, used by `npm run typecheck`. Quorum itself has no runtime dependencies.

## Run

```bash
npm start
```

Then open the URL it prints — `http://127.0.0.1:7777` by default. Quorum binds to loopback only; it is single-user by design and has no authentication. Requests that change anything must be `application/json` and same-origin, so a page you happen to have open in another tab cannot spend your rate-limit allowance or run your agents over your repository.

## First use

1. **Agents → import one.** Pick an engine, give it the model you actually have access to, and give it a friendly name like `Nadia`. If you leave the name blank it takes the model's name. Add a persona — a sentence about what this member should care about — and it will be given to that member on every turn.

   The model matters: use one your account can actually reach. A model your plan does not include fails the turn, and Quorum will tell you so in the room rather than going quiet.

2. **New room.** Give it a name and the absolute path to a project folder, tick the members you want, or press **Select all**. The folder is where members read from.

3. **Tag someone.** `@Nadia what does src/budget.ts protect against?` Members answer only when tagged — an untagged message reaches nobody. A member can tag another member to bring them in, and that chain is capped.

## What it costs

Every turn spends your subscription allowance. Two things are worth knowing before you leave it running:

**Cost tracks the number of turns, not the length of the conversation.** Roughly 80% of any turn is the agent's own system preamble, paid again on every turn, because each turn is a fresh process. A long room is not expensive; a chatty one is. This is why members only speak when tagged, and why cascades are capped.

**Members are launched with a stripped configuration on purpose.** Claude Code members get `--strict-mcp-config`, an empty settings file and a pinned `--model`. Measured on one machine, a default-configured turn cost 92,582 input tokens against 45,672 for a stripped one — for the same trivial prompt. If you "fix" this by handing members your own configuration, you roughly double what every turn costs, forever.

## Configuration

| Variable | Default | What it does |
|---|---|---|
| `QUORUM_PORT` | `7777` | Port to listen on. |
| `QUORUM_HOME` | `~/.quorum` | Where the SQLite database and the empty settings file live. |

Budget defaults are in `src/budget.ts`: 12 turns per round, cascade depth 2, 200 turns per room per day. A round starts when you send a message. When a budget stops a round, the room says so — silence from a spent budget would otherwise look exactly like members having nothing to add.

## Development

```bash
npm test
```

```bash
npm run typecheck
```

## Not built yet

Polls that bind, artifacts and review rounds, per-member git worktrees, the decision record, and a rolling summary for long rooms (rooms currently send every message a member has not seen, with no summarisation).

## License

MIT. See `LICENSE`.
