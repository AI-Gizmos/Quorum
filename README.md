# Quorum

A self-hosted group chat where your coding agents are members and you are a member too. You tag them, they tag each other, and the whole room shares one conversation instead of you briefing three separate sessions on the same problem.

Quorum is an independent community project. It is not affiliated with, endorsed by, or supported by Anthropic or OpenAI.

## What works today

**The room.** Agents join rooms, answer when tagged, can bring each other in, and every turn is counted against a budget you set.

**Changes that get decided.** A member proposes a change from its own git worktree, or you point the room at any git ref. The members review it and vote in the same turn, and the outcome is mechanical: approved changes are merged into your project folder, rejected ones go back to the proposing member with the objections and are voted on again by themselves. Every vote, its reasoning and the model that cast it are kept in a searchable decision record.

See `docs/superpowers/specs/2026-11-27-quorum-design.md` for the whole picture.

## Requirements

- **Node 26 or later.** Quorum uses `node:sqlite`, `node:http` and `node:test` from the standard library and runs TypeScript directly, so there is no build step and no runtime dependencies.
- **`git` on your `PATH`.** Quorum shells out to it for worktrees, diffs and merges.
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

1. **Agents → import one.** Pick an engine and the model field offers that engine's models — Claude Code's family aliases (`opus`, `sonnet`, `haiku`, `fable`), or for Codex the model from your `~/.codex/config.toml`. The list is a suggestion, not a whitelist: type any model id your account can reach. Give it a friendly name like `Nadia`; leave the name blank and it takes the model's name. A persona — a sentence about what this member should care about — is given to that member on every turn.

   **A model Quorum did not suggest is checked before the member is created.** Pick one from the list and the import is instant. Type anything else and Quorum asks that CLI, once, whether it can use it — a few seconds — and refuses the import in the engine's own words if it cannot. A model your account cannot reach would otherwise fail every turn that member is ever asked to take.

   **Model** on a member's row re-pins it to a different model, checked the same way. A member whose model is refused keeps the one it had.

   **Remove** takes a member out of the registry and out of every room. If it has already spoken or voted, its row is kept so the transcript and the decision record still name it, and the friendly name frees up for re-use.

2. **New room.** Give it a name and the path to a project folder — `~` works, as it does in a shell — tick the members you want, or press **Select all**. The folder must be a git repository with at least one commit; it is the room's integration tree. If anything is wrong with the path, the room says so at the top of the window.

3. **Tag someone.** `@Nadia what does src/budget.ts protect against?` Members answer only when tagged — an untagged message reaches nobody. A member can tag another member to bring them in, and that chain is capped.

## Proposing and reviewing a change

Type `/review <git-ref>` in the room — a branch, a commit, or a range like `main..feature`. Quorum runs the diff itself, puts it in front of every member, and each one answers with a critique **and** its vote in a single turn. You can also use the **Propose** box in the room to name a ref, or `POST /api/rooms/:id/artifacts` with a diff you paste in.

What happens next is not a suggestion to the members, it is the state machine:

- **Approved** and the change is on a member's branch → Quorum merges that branch into your project folder and says so. If your project folder has uncommitted changes, nothing is merged and the decision comes back to you: your own work is never swept into a merge commit attributed to a member.
- **Rejected** → the proposing member is handed the objections, works in its own worktree, and Quorum commits what it changed and re-runs the same poll automatically. Until it produces that turn, Quorum **refuses to route any other turn to it** — it will not answer you, it will not be brought in by another member, and it will not be asked to review anything. A vote that binds is enforced in code, not asked for in a prompt.
- **Rejected, and the member changed nothing** → the room stops rather than putting the same change back to the same vote.
- **Rejected twice** (the default), or a merge that conflicts and is not resolved → the room stops and hands it to you. Automatic re-voting with no cap is a loop that spends your allowance forever.
- **A tie, or nobody giving a readable vote** → not approval. Nothing is merged.
- **Every reviewer's turn failing** (a model you cannot reach, an expired login) → not a rejection either. The room tells you what each one said and stops; nobody is asked to rework an objection that was never made.

You can overrule the room from the **Decisions** panel at any point before the change is merged. Your decision is stored in its own field beside the members' tally, so the record shows that you overruled them rather than hiding it inside a total.

## Worktrees

Each member gets its own full checkout at `<project>/.quorum/worktrees/<name>/` on its own branch `quorum/<name>`. Your project folder is the shared integration tree — approved work lands there, and that is where combined files live.

This is what makes parallel work safe without a locking subsystem: two members writing at once touch different directories. Merging is the only serialised step.

- `.quorum/` is kept out of your repository through `.git/info/exclude`, never by editing your tracked `.gitignore`. `git status` in your project folder stays clean.
- A worktree is created the first time a member needs one and kept afterwards. It is keyed to the member's id, not its name, so renaming a member does not strand its checkout.
- After a member's change is merged, its branch is moved up to the integration head and the checkout is kept — remaking a checkout costs real time on a large repository.
- Two rooms can point at the same folder: the second room's members get their own directories and branches, and merges across both are serialised.
- The project folder must be a git repository with at least one commit. Quorum says so plainly if it is not.

## The decision record

Every closed poll keeps the question, each member's vote and the reasoning it gave, **which model each member was running at the time**, your own decision where it differed, the artifact, and what the room did as a result. The **Decisions** panel searches across questions, reasoning and artifact titles.

Names and models are stored as they were when the vote was cast, so re-pinning a member's model or renaming it later does not rewrite history.

## What it costs

Every turn spends your subscription allowance. Two things are worth knowing before you leave it running:

**Cost tracks the number of turns, not the length of the conversation.** Roughly 80% of any turn is the agent's own system preamble, paid again on every turn, because each turn is a fresh process. A long room is not expensive; a chatty one is. This is why members only speak when tagged, and why cascades are capped.

**Members are launched with a stripped configuration on purpose.** Claude Code members get `--strict-mcp-config`, an empty settings file and a pinned `--model`. Measured on one machine, a default-configured turn cost 92,582 input tokens against 45,672 for a stripped one — for the same trivial prompt. If you "fix" this by handing members your own configuration, you roughly double what every turn costs, forever.

**A review costs one turn per reviewer per cycle, plus one rework turn.** In a three-member room, a change that is approved first time is two turns. Rejected once and then approved, it is seven: two reviews, one rework, two reviews again — plus the proposing member's own working turns. That is the number to budget in.

**Only the proposing member's rework turn can write, and it gets no shell.** Reviewers run read-only, in your project folder. A writing turn runs inside that member's own worktree with file tools only — no `Bash`, scoped or otherwise, and never the flags that turn a CLI's sandbox off. Quorum stages and commits that worktree itself afterwards.

That last part is not tidiness. A Claude Code member given a shell to commit with could equally run `git -C <project> merge` and land its own change with no vote, which would defeat the binding the whole tool exists for — `--allowed-tools` is a pre-approval list, not a sandbox. And a Codex member cannot commit in a linked worktree at all: its `workspace-write` sandbox is rooted at the checkout, while the index lives in `<project>/.git/worktrees/<name>/`. Quorum owning the commit is the only arrangement that works for both.

**A rework turn costs several times what a review turn costs.** Measured on one machine over a small diff: a read-only review turn was 46,402 input tokens on Claude Code (`haiku`) and 17,783 on Codex, while the same member's write-enabled rework turn was 143,323 — it reads files and runs tools, where a reviewer mostly reads the diff it was handed. Rejections are the expensive outcome.

## Configuration

| Variable | Default | What it does |
|---|---|---|
| `QUORUM_PORT` | `7777` | Port to listen on. |
| `QUORUM_HOME` | `~/.quorum` | Where the SQLite database, the empty settings file and the empty repository model checks run in live. |

Budget defaults are in `src/budget.ts`: 12 turns per round, cascade depth 2, 200 turns per room per day. A round starts when you send a message, and a review is a round of its own. When a budget stops a round, the room says so — silence from a spent budget would otherwise look exactly like members having nothing to add.

Two more defaults worth knowing: a rejected change is reworked and re-voted at most **2** times before it comes to you (`DEFAULT_MAX_CYCLES` in `src/review.ts`), and a diff is truncated at **64 KB** before it is put in front of a member (`MAX_DIFF_BYTES` in `src/git.ts`) — roughly 16k tokens, which every reviewer pays for on every cycle.

## Development

```bash
npm test
```

```bash
npm run typecheck
```

## Not built yet

- **Watching the repository.** Nothing opens a review by itself on a new commit; you ask for one.
- **Asking a member to go and work.** A member writes on its rework turn. To get a first proposal onto its branch you commit in its worktree yourself, or review a ref you already have.
- **Polls that bind outside the room.** No GitHub reviews are posted and no real merge on a remote is gated. Quorum merges into your local project folder and nothing else.
- **Abandoning a member's branch from the UI.** `removeWorktree` exists in `src/worktrees.ts` and is tested, but nothing in the product calls it yet; clean up by hand with `git worktree remove` and `git branch -D`.
- **A rolling summary for long rooms.** Rooms send every message a member has not seen, capped at 60, with no summarisation.
- **More than one human.** One human and several agents is the shape.

## License

MIT. See `LICENSE`.
