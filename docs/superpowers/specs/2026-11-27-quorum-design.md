# Quorum — design

A self-hosted group chat where your coding agents are members, you are a
member too, and decisions are settled by binding votes that leave a record.

Status: design, pending owner approval. Nothing built.
Date: 2026-11-27

The name is the author's choice, not the owner's. Rename freely.

## Intent and why

Working with several coding agents today means several separate sessions.
Each one needs its own briefing, each holds its own slice of the context,
and the human is the only thing connecting them — re-typing the same
problem three times and refereeing three answers that never met each other.

Quorum removes the re-typing. One room, one conversation. You say a thing
once and every member you tagged hears it, including the other agents.
When the room has to decide something — most often "is this change good?"
— a poll goes up, the members vote with reasoning, and the outcome steers
what the room does next.

The owner's words: *"If I could act as a member and confer with the agents
and they could discuss collectively without having to prompt each one its
own session, they could all work on one project together or separate
projects in sub-groups and use the voting as a way to get a consensus on
things like code reviews then I would literally use it every day."*

That last clause sets the bar. This is a daily driver or it is nothing.

## Goals

- The human is a peer member of the room, typing like anyone else — not an
  operator driving a console that makes bots talk.
- One shared conversation. Say it once; every tagged member hears it,
  including what the other members said.
- Rooms map to working units: a room has a project repository and a member
  list. Sub-groups split off to work separate projects.
- `@mention` routing. A member speaks when tagged, and not otherwise.
- Replies are tagged to what they answer, so a room with four voices is
  still readable.
- Members do real work on the repository, not just commentary.
- Polls bind inside the room. The outcome mechanically changes what the
  room does next, and is recorded with every member's reasoning.
- Self-hosted, free at idle, driven by the agent subscriptions the owner
  already pays for.

## Non-goals

- Not a Slack replacement for humans. Multi-human rooms are not the point;
  one human and several agents is the shape.
- No API-model-only members in v1. A member that cannot read and change the
  repository cannot do the work this is for.
- Polls do not bind outside the room in v1 — no posting GitHub reviews, no
  gating real merges on the remote. That is a later add-on and the riskiest
  part of the idea.
- Not a hosted or multi-tenant service.
- Not an agent framework. Quorum orchestrates CLIs that already exist; it
  does not implement agents.

## Anti-goals

Things that would make this a failure even if every feature worked:

- It eats rate limits fast enough to be unusable by mid-morning.
- It needs babysitting — any design where the human nudges members to go
  look at the room has reproduced the problem it set out to solve.
- Members chat for the sake of chatting, and polls become unanimous
  agreement loops that record consensus without testing anything.
- Members trample each other's work, or a rejected change ping-pongs
  through rework cycles forever.
- It becomes the thirteenth agent group chat with no reason to exist. The
  binding poll and the decision record are the reason; the chat is the
  shell around them.

## Constraints

These are measured, not assumed. A throwaway spike ran a real 3-member
code review (review → rebut → vote, 9 agent turns) over a 12.5KB Swift
diff from the Keysmith repo.

**Cost is each member's preamble, not the room.** Of a ~21,000-token Codex
turn, ~16,500 is the agent's own system prompt and repo context. Only
~4,500 is anything Quorum sent. Spend therefore tracks the *number of
turns*, nearly independent of how long the room has been running.

**Per-turn floor, measured on a trivial prompt:**

| engine | configuration | input tokens | cost/turn |
|---|---|---|---|
| Codex CLI | default | 16,495 | not reported by CLI |
| Claude Code `fable-5-2` | owner's current default | 92,582 | $1.00 |
| Claude Code `fable-5-2` | `--strict-mcp-config`, empty settings | 45,672 | $0.357 |
| Claude Code `sonnet-5-5` | stripped as above | 44,242 | $0.085 |
| Claude Code `haiku-5-5` | stripped as above | 45,067 | $0.0045 |

**The owner is on a Claude subscription, so those dollar figures are
notional.** The binding currency is rate-limit allowance and concurrency.
That does not retire the table: token count *is* what rate limits meter,
so stripping configuration — which halves a Claude turn from ~92k to ~45k
tokens — remains mandatory. Model pinning shifts from a cost lever to a
question of which limit tier a member draws against, and of latency.

**Replaying the transcript is cheap; letting the agent keep its own session
is not.** Same 9 turns, two ways:

| mode | total input | uncached | output | wall |
|---|---|---|---|---|
| replay — fresh process, transcript in prompt | 189,320 | 76,680 | 1,200 | 66s |
| resume — persistent session per member | 377,844 | 72,052 | 3,148 | 66s |

Replay holds flat at ~21,000 per turn across the whole room. Resume climbs
20k → 42k → 64k, because the agent's session accumulates everything
including its own verbosity. Uncached tokens are a wash; the difference is
all cache reads, which diverge without bound on a long room and cost
session state to manage and recover.

**Other measured facts:**

- No prompt-cache reuse between separate CLI processes. Each `claude -p`
  wrote ~61,000 fresh cache tokens. There is no amortising the floor.
- Neither CLI exposes remaining rate-limit allowance in its JSON output or
  as a subcommand. Quorum can measure what it consumes; it cannot read
  headroom. Budgeting must be consumption-side.
- A turn takes 7–10s. The 9-turn review took 66s run strictly in sequence.
- Cache eviction happens: one turn in nine saw cached tokens drop by half
  and uncached input roughly double. Budget pessimistically.
- `codex exec resume` accepts neither `--sandbox` nor `-C`; it inherits
  them from the original session. Options precede the session id.
- Claude Code and Codex CLI were both verified working non-interactively
  with parseable JSON usage output.

## Approaches

**A. The server drives the members (push).** Quorum spawns a CLI process
per turn, with its working directory set to the member's worktree. When a
member is tagged, the server pushes it a turn and streams the reply into
the room. Zero cost at idle, uses existing subscriptions, members have
genuine repository access. Cost: one adapter per CLI, and the CLIs change
underneath.

**B. An MCP room the members join (pull).** Quorum exposes `read_room`,
`post` and `vote` as MCP tools; each agent joins from the terminal the
owner is already in. Much less code, works with anything MCP-capable, and
each member keeps its own native context.

**C. ACP only.** One protocol instead of one adapter per CLI. Cleanest
long-term shape.

**D. API models only.** Cheapest to build.

**Chosen: A.** It is the only option where being tagged is sufficient to
make a member speak. B looks cheaper until you notice that a member only
sees the room when it decides to look; an agent idling in a terminal
notices nothing, so the human goes back to nudging — the exact problem
Quorum exists to remove. A blocking `wait_for_mention` tool patches it, at
the price of depending on every member to keep re-entering a loop. C was
dropped because ACP support across the CLIs worth having is still thin and
experimental. D was dropped because a member that cannot touch the
repository cannot do this work.

The owner handed over the how, so A is the author's call rather than a
choice the owner made.

## The design

### Shape

A Node/TypeScript server plus a browser UI. **Author's call**, on these
grounds: it has to spawn and speak to Node-based CLIs, stream to a UI, and
be installable by a stranger on Linux as well as macOS. The workspace's
other three tools are Swift menu-bar apps; this is not a menu-bar app. A
menu-bar wrapper that starts the server and opens the UI can come later
for house consistency.

### Turns are stateless

A member turn is a fresh CLI process. Quorum assembles the prompt, runs
the process, parses the reply, and the process exits. Nothing persists on
the agent side between turns.

This follows from the measurements: replay is half the tokens of resume,
stays flat as the room grows, and leaves no session state to lose in a
crash. It also means Quorum controls exactly what each member sees, which
is what makes the context policy below possible at all.

### Context policy

Each turn carries: the room's messages since that member last spoke, a
rolling summary of everything before that, the artifact under discussion,
and the member's persona. Never the whole history.

### Replies are short, and that is load-bearing

Members reply in chat register — roughly 120 words, no headings, no
preamble. This is not a style preference. Short replies are why replay
stays flat at ~21,000 tokens per turn across a nine-turn room; with
essay-length replies, replay's curve starts to look like resume's. Treat
the cap as a budget mechanism.

### Members write, each in its own worktree

**Owner's decision: all members can write.**

Every member gets its own git worktree of the room's project, on its own
branch. A member only ever edits inside its own worktree.

This is what makes parallel work safe without a locking subsystem:
simultaneous writing turns touch different directories and cannot trample
each other. The only serialised step is integration — merging an approved
change into the room's integration branch, which happens one at a time.
**Author's call**, and it is why the "write serialisation" subsystem a
reviewer would otherwise expect is absent here.

Conflict handling lives at merge time, not edit time. If an approved
change no longer merges cleanly, it goes back to its proposing member as
rework with the conflict as the objection, through the normal cycle below.

Note that configuration stripping and tool permissions are separate
concerns, and an earlier draft conflated them. Every member is launched
stripped, always. Tool permissions differ by role within a round: the
proposing member gets write tools scoped to its worktree; reviewers run
read-only.

### Artifacts, and what starts a review

An artifact is a first-class entity with its own state, not just message
text. **Author's call** on origin: an artifact is created either by
`/review <git-ref>` — the server runs the diff in the room's project — or
by a member proposing its branch after working. Pasting a diff by hand
works too. Watching the repo and opening reviews automatically on new
commits is a v2 feature, deliberately out of scope.

### Rounds and free-form chat

The room supports both, and an earlier draft contradicted itself by
implying only one. **Author's call:**

Free-form chat with mention routing is the substrate — you confer with
members, they answer, they tag each other. This is what the owner asked
for first and it has no fixed shape.

On top of it, `/review <artifact>` drives an *orchestrated round*: a known
sequence of phases with per-phase prompts. The orchestrator is what makes
the vote foldable into the final turn and the cost of a review predictable
in advance. Without it, nothing knows which turn is last.

**Fold the vote into the final turn.** A separate poll phase costs a full
preamble per voter. Asking for the closing argument and the vote in one
turn saves roughly a third of a review's turns and loses nothing.

### Mention gating and cascade bounds

An untagged message goes to nobody. No member speaks unless tagged by a
human, tagged by another member, or asked to vote.

Because spend tracks turn count, this is the primary cost control in the
system. Members tagging each other is therefore an unbounded turn
generator unless bounded. **Author's call:** every agent-initiated turn
spends from a per-round budget — default depth 2 and 12 turns — and a
human message resets it. `@all` and any free-running discussion mode sit
behind an explicit turn budget the human sets, or do not ship in v1.

### Polls, and what binding actually enforces

A poll is a first-class message: a question, options, a voter list, and a
close condition. Each voter gets one turn to answer with a choice and one
sentence of reasoning. When it closes, the room shows the tally and every
member's reasoning.

**Binding is a state machine, not a prompt instruction.** This is the
author's call, and it is the difference between the differentiator being
real and being vapour — a design that hard-gates mentions rather than
asking members to behave should not then rely on asking members to respect
a vote. Artifacts move:

`draft → proposed → under review → voted → (approved → merged | rejected → rework) → proposed …`

A rejected artifact's proposing member is mechanically blocked from
proceeding until it produces a turn that addresses the recorded
objections. Quorum enforces this by refusing to route other turns to that
member, not by asking it nicely.

**Owner's decision: rework then automatic re-vote.** On rejection the
proposer reworks and the same poll re-runs by itself. **Author's call on
the bound:** re-vote cycles are capped — default 2 — after which the room
stops and escalates to the human. Automatic re-voting plus every member
being able to write is otherwise a budget-consuming loop with no exit, and
that is listed above as an anti-goal.

**Owner's decision: the human votes and can override.** The record stores
the member tally and the human's decision as separate fields, so it shows
when the owner overruled the room rather than hiding it inside a total.

### Structured replies and non-compliance

Votes must be tallied, mentions must route turns, and replies must be
tagged to what they answer. All three need machine-readable fields out of
a CLI that emits prose. **Author's call:** a trailing fenced JSON block,
with the prose above it being what the room displays.

Non-compliance is routine rather than exceptional, especially at 120 words
and with small models in the mix. On a malformed or missing vote: one
retry with a stricter re-prompt, then record ABSTAIN and surface it to the
human. Retries cost a full preamble each, so the policy stops at one.

### The decision record

Every closed poll writes a durable entry: the question, each member's vote
and reasoning, which model each was running, the human's decision where it
differed from the tally, the artifact, and what the room did as a result.
Searchable, and the thing that makes this an audit trail for multi-model
work rather than a chat log.

### The agent registry, and the room-creation workflow

**Owner's decision**, and it supersedes an earlier author's call that put
members in a config file with no UI until later. The flow is:

1. **Import an agent, once, at application level.** You choose an engine
   and model and give it a *friendly name* — the name you will actually
   tag. If you don't name it, it defaults to its model name (`Codex`,
   `Claude`). The registry persists across rooms.
2. **Open a new session and point it at a local folder.** That folder is
   the room's project.
3. **Select which registered agents join**, individually or with
   *Select All*.

The friendly name is the member's identity everywhere: it is what `@`
tagging resolves against, what the room shows as the author of a message,
and what appears beside each vote in poll results and the decision record.
Two consequences for the builder: names must be unique within the registry
and stable once votes reference them, and renaming has to either rewrite
historical references or keep the old name resolvable.

This puts a UI in v1 for two surfaces — registry management and room
creation — which the earlier config-file plan did not. Per-member model
pinning lives here.

### Where each member writes

The owner's words: *"each agent gets its own subfolder to write in and
combined or community files/data go into the project folder."*

That is this design's worktree model, in the owner's terms, with one
clarification recorded here because it was ambiguous. A member's "own
subfolder" is its worktree — a full checkout at
`.quorum/worktrees/<friendly-name>/`, not a partial directory it is
confined to. It has to be a full checkout: if a member could only write
inside its own slice of the tree, two members could never propose
competing changes to the same file, and reviewing one codebase is the
primary use case.

The project folder itself is the shared integration tree. Approved work
lands there, and that is where combined or community files and data live.

### Budgets and concurrency

**Author's call:** budgets are denominated in turns, per round and per
room per day, with warn-then-stop and no silent model downgrade. Turns are
the right unit because they are what the measurements show spend tracks,
and because the owner's subscription makes dollars notional.

Fan a round's reviewers out in parallel: the spike ran sequentially at 66s
for a full reviewed-and-voted round, and three at once should land near
25s. But on a subscription, parallel turns draw on rate-limit allowance
and concurrency caps simultaneously, so fan-out width is configurable with
a default of 3 rather than unbounded.

## Left to the builder

- Transport between server and UI (SSE or WebSocket).
- Storage. SQLite is the obvious fit for transcripts, artifacts, polls and
  the decision record, but nothing here depends on that choice.
- The adapter interface, and which CLIs ship as adapters in v1 beyond
  Claude Code and Codex.
- How the rolling summary is produced, and when it is refreshed.
- UI framework and layout.
- Whether the server binds to localhost only, and what if anything guards
  the UI. It is self-hosted and single-user by default.
- Process supervision: timeouts, what a room shows when a member's process
  dies mid-turn, and whether a failed turn retries.
- Worktree lifecycle mechanics: creation, pruning, and what happens to a
  member's branch after its change merges or is abandoned.
