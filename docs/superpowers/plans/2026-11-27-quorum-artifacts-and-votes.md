# Quorum — Artifacts and Binding Votes — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A member proposes a change from its own git worktree, the room reviews and votes in one turn each, and the outcome mechanically merges the change or sends it back for rework and an automatic re-vote — with every vote, its reasoning and the model that cast it kept in a searchable decision record.

**Architecture:** Plan 1's room gains four state-owning modules — `git.ts` (every git invocation, injectable for tests), `worktrees.ts` (one checkout per member per room), `artifacts.ts` (the state machine) and `polls.ts` (votes, tally and the decision record) — plus `review.ts`, an orchestrator that drives a round over them. Binding is enforced in code, not in prompts: the router refuses to route turns to a member whose change was rejected, and the orchestrator re-runs the poll by itself. Review turns are read-only in the project folder; only the proposer's rework turn gets write tools, and only inside its own worktree.

**Tech Stack:** Node ≥ 26, TypeScript run through Node's built-in type stripping (no build step), `node:sqlite`, `node:http`, `node:test`, and the `git` CLI. Vanilla ES modules and CSS in the UI. Zero runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-11-27-quorum-design.md`

**Plan 1:** `docs/superpowers/plans/2026-11-27-quorum-the-room.md` — built, 105 tests passing. This plan modifies `src/turn.ts`, `src/router.ts`, `src/server.ts`, `src/db.ts`, `src/transcript.ts`, `src/engines/*` and `ui/app.js`, and adds nothing that plan 1 already does.

**Scope:** This is plan 2 of 2, and it is everything plan 1 deliberately left out: per-member worktrees, artifacts as first-class entities with a state machine, orchestrated review rounds with the vote folded into the final turn, polls that bind mechanically, and the decision record. It also picks up two items deferred from plan 1's review, because it is already changing the same code: `messages.reply_to` is stored but never validated or rendered (Task 6, Task 10), and the composer autocompletes from every registered agent rather than the room's members, because no endpoint exposes membership (Task 9, Task 10).

## Global Constraints

- Node floor `>=26.0.0` in `package.json` `engines`. Verified working on v26.13.1.
- Zero runtime dependencies. `typescript` and `@types/node`, pinned to exact versions, remain the only devDependencies. The `git` CLI is a runtime *prerequisite*, documented in the README, not a dependency.
- `LICENSE` is MIT, copyright holder exactly `AI-Gizmos`.
- No secrets and no absolute paths under `/Users/<name>` in any committed file. Runtime state lives at `process.env.QUORUM_HOME ?? path.join(os.homedir(), '.quorum')`; a room's worktrees live under its own project folder.
- Build products are never committed. Worktrees live at `<project>/.quorum/worktrees/<slug>/` and are kept out of the user's repository through `.git/info/exclude`, never by editing their tracked `.gitignore`.
- Every Claude Code member is launched stripped, always: `--strict-mcp-config`, `--settings <empty-json-file>`, an explicit `--model`, `--output-format json`.
- Members reply in at most 120 words. This is a budget mechanism: it is why replaying the room stays flat at roughly one turn's worth of tokens.
- Replay, never resume. A turn is always a fresh process. Never `codex exec resume` or `claude --resume`.
- Read-only by default. A turn gets write tools only when the orchestrator asks for them, and then only with its working directory set to that member's own worktree.
- Defaults: cascade depth 2, 12 turns per round, fan-out width 3, re-vote cycles 2, artifact diff cap 64 KB.
- A tie, an all-abstain poll or a poll with no reviewers is **not** approval. Failing closed is the only safe default for a mechanism whose whole purpose is to gate a merge.
- Every unit test in plan 1 injects a fake `spawn`, and three real defects hid in exactly that gap until `tests/turn.integration.test.ts` drove the real one. Anything that shells out to `git` gets an integration test against a real temporary repository.

## Review Focus

Five conditions the spec implies that no task's happy path exercises. Each has its test added to the task that owns the code.

1. The room's project folder is not a git repository, or is one with no commits yet — worktree creation must fail with a sentence the human can act on, never a raw git error or a half-made checkout. (Task 2)
2. An approved change no longer merges: the integration tree is dirty, or the merge conflicts. The merge must leave no half-merged tree, and the conflict becomes the objection that sends the artifact back through rework. (Task 7)
3. A friendly name that is not a legal path or branch component — a space, a dot segment, a slash, an emoji — or two different names that reduce to the same directory. (Task 2)
4. A reviewer that returns no vote, or a vote outside the poll's options: one stricter retry, then `abstain` recorded and surfaced. An all-abstain or tied poll must not merge anything. (Task 6, Task 4)
5. A `replyTo` naming a message in another room, or an id that does not exist — a member can claim any id, so it must be dropped rather than stored. (Task 6)

---

### Task 1: Git plumbing

**Files:**
- Create: `src/git.ts`
- Test: `tests/git.test.ts`, `tests/git.integration.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `type GitResult = { stdout: string; stderr: string; code: number | null }`; `type GitFn = (cwd: string, args: string[]) => Promise<GitResult>`; `nodeGit: GitFn`; `git(cwd: string, args: string[], run?: GitFn): Promise<string>` (trimmed stdout, throws on non-zero); `assertRepo(cwd: string, run?: GitFn): Promise<void>`; `currentBranch(cwd: string, run?: GitFn): Promise<string>`; `isClean(cwd: string, run?: GitFn): Promise<boolean>`; `diffRef(cwd: string, ref: string, run?: GitFn): Promise<string>`; `mergeBranch(cwd: string, input: { branch: string; message: string }, run?: GitFn): Promise<{ merged: boolean; conflict: string | null }>`; `MAX_DIFF_BYTES = 64_000`.

Every later task takes `git?: GitFn` and threads it down, exactly as plan 1 threads `spawn?: SpawnFn`. `nodeGit` is the only thing in the codebase that spawns `git`.

- [ ] **Step 1: Write the failing unit test**

```ts
test('git throws the last stderr line, not the whole stream', async () => {
  const run = fakeGit({ stdout: '', stderr: 'hint: something\nfatal: bad revision\n', code: 128 });
  await assert.rejects(() => git('/tmp', ['rev-parse', 'nope'], run), /fatal: bad revision/);
});

test('assertRepo names the two ways a folder can fail to be usable', async () => {
  await assert.rejects(
    () => assertRepo('/tmp/x', fakeGit({ stdout: '', stderr: 'fatal: not a git repository', code: 128 })),
    /not a git repository/);
  await assert.rejects(
    () => assertRepo('/tmp/x', fakeGitSequence([
      { stdout: 'true', stderr: '', code: 0 },
      { stdout: '', stderr: 'fatal: needed a single revision', code: 128 },
    ])),
    /has no commits yet/);
});

test('a diff larger than the cap is truncated with a marker, not sent whole', async () => {
  const huge = 'diff --git a/x b/x\n' + 'x'.repeat(MAX_DIFF_BYTES * 2);
  const out = await diffRef('/tmp', 'HEAD', fakeGit({ stdout: huge, stderr: '', code: 0 }));
  assert.ok(out.length < MAX_DIFF_BYTES + 200);
  assert.match(out, /truncated/i);
});

test('a merge that conflicts reports the conflict and aborts', async () => {
  const run = fakeGitSequence([
    { stdout: '', stderr: 'CONFLICT (content): Merge conflict in a.txt\nAutomatic merge failed', code: 1 },
    { stdout: '', stderr: '', code: 0 },
  ]);
  const out = await mergeBranch('/tmp', { branch: 'quorum/nadia', message: 'm' }, run);
  assert.equal(out.merged, false);
  assert.match(out.conflict!, /Merge conflict in a.txt/);
  assert.deepEqual(run.calls[1]!.args, ['merge', '--abort']);
});
```

- [ ] **Step 2: Run the test and confirm it fails for the right reason**

Run: `node --test tests/git.test.ts`
Expected: FAIL — module `../src/git.ts` not found.

- [ ] **Step 3: Implement `src/git.ts`**

`nodeGit` spawns `git` with `cwd`, collects both streams, and attaches an `error` listener to every stream and to the child — plan 1's integration test found that a missing listener is an uncaught exception that takes the server down. It never writes to stdin.

`git()` rejects with the last non-empty stderr line, falling back to `git <args> exited with code N`. `assertRepo` runs `rev-parse --is-inside-work-tree` then `rev-parse --verify HEAD`, mapping the second failure to `Error('project path has no commits yet: ' + cwd)` — a repository with no commits cannot have a worktree added, and the raw git wording ("needed a single revision") tells a human nothing.

`diffRef` resolves a ref as follows, and this is the plan's call because the spec only says "the server runs the diff": a ref containing `..` is passed to `git diff <ref>` unchanged; any other ref uses `git diff --merge-base HEAD <ref>`, which is what a branch proposed for review means; and when that comes back empty — the ref is already an ancestor of HEAD, so the human means that commit itself — it falls back to `git show --patch --no-color <ref>`. Output over `MAX_DIFF_BYTES` is cut at a line boundary with a trailing `\n[... diff truncated at N bytes ...]`, because every reviewer pays for the whole artifact in its prompt.

`mergeBranch` runs `merge --no-ff -m <message> <branch>`; on failure it runs `merge --abort` (ignoring that command's own exit code) and returns the conflict text, so the integration tree is never left mid-merge.

- [ ] **Step 4: Write the integration test against a real repository**

```ts
// Drives the REAL nodeGit against a temporary repository.
test('a real repo reports its branch, cleanliness and a branch diff', async () => {
  const repo = await tempRepo();            // git init, one commit of a.txt
  await assertRepo(repo);
  assert.equal(await isClean(repo), true);
  await git(repo, ['checkout', '-b', 'feature']);
  await write(repo, 'a.txt', 'changed');
  await git(repo, ['commit', '-am', 'change a']);
  await git(repo, ['checkout', '-']);
  assert.match(await diffRef(repo, 'feature'), /^diff --git/m);
  assert.match(await diffRef(repo, 'feature'), /changed/);
});

test('a real merge conflict leaves no merge in progress', async () => {
  const repo = await conflictingRepo();     // main and feature both change a.txt
  const out = await mergeBranch(repo, { branch: 'feature', message: 'merge feature' });
  assert.equal(out.merged, false);
  assert.ok(out.conflict);
  assert.equal(await isClean(repo), true, 'merge --abort ran');
});

test('an empty repository and a non-repository both fail by name', async () => {
  await assert.rejects(() => assertRepo(await tempDir()), /not a git repository/);
  await assert.rejects(() => assertRepo(await emptyRepo()), /no commits yet/);
});

test('a ref already merged yields that commit own diff rather than nothing', async () => {
  const repo = await tempRepo();
  const sha = await git(repo, ['rev-parse', 'HEAD']);
  assert.match(await diffRef(repo, sha), /^diff --git/m);
});
```

Test helpers live in the test file and set `GIT_AUTHOR_*`, `GIT_COMMITTER_*` and `-c init.defaultBranch=main` explicitly, so the suite does not depend on the machine's git identity or default branch name.

- [ ] **Step 5: Run both tests and confirm they pass**

Run: `node --test tests/git.test.ts tests/git.integration.test.ts`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/git.ts tests/git.test.ts tests/git.integration.test.ts
git commit -m "feat: git plumbing with a capped diff and an aborting merge"
```

---

### Task 2: Per-member worktrees

**Files:**
- Create: `src/worktrees.ts`
- Modify: `src/db.ts` — add the `worktrees` table to `SCHEMA`
- Test: `tests/worktrees.test.ts`, `tests/worktrees.integration.test.ts`

**Interfaces:**
- Consumes: `git`, `assertRepo`, `currentBranch`, `GitFn` (Task 1); `Room`, `Member` (plan 1 `src/rooms.ts`).
- Produces: `type Worktree = { roomId: number; agentId: number; path: string; branch: string }`; `slugFor(name: string): string`; `ensureWorktree(db, input: { room: Room; member: Member; git?: GitFn }): Promise<Worktree>`; `getWorktree(db, roomId: number, agentId: number): Worktree | null`; `listWorktrees(db, roomId: number): Worktree[]`; `refreshWorktree(db, input: { room: Room; worktree: Worktree; git?: GitFn }): Promise<void>`; `removeWorktree(db, input: { room: Room; agentId: number; git?: GitFn }): Promise<void>`.

New table, added to `src/db.ts`: `worktrees(room_id INTEGER NOT NULL REFERENCES rooms(id), agent_id INTEGER NOT NULL REFERENCES agents(id), path TEXT NOT NULL, branch TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (room_id, agent_id))`.

The table, not the friendly name, is the source of truth for where a member writes. That is what makes a rename safe: the spec requires names to stay resolvable after a rename, and a path derived from the current name would strand a checkout with uncommitted work in it every time the human relabels a member.

- [ ] **Step 1: Write the failing unit test**

```ts
// Review Focus 3
test('slugFor survives names that are not legal path or branch components', () => {
  assert.equal(slugFor('Ada Lovelace'), 'ada-lovelace');
  assert.equal(slugFor('Dr. Grim'), 'dr-grim');
  assert.equal(slugFor('../../etc/passwd'), 'etc-passwd');
  assert.equal(slugFor('feature.lock'), 'feature-lock');
  assert.equal(slugFor('Ωmega 🙂'), 'mega');
  assert.equal(slugFor('—'), 'member');
  assert.ok(!slugFor('a..b').includes('..'));
});

// Review Focus 3
test('two names that reduce to the same slug get different directories', async () => {
  const db = fresh();
  const room = roomWith(db, ['Ada Lovelace', 'ada lovelace']);
  const [first, second] = roomMembers(db, room.id);
  const a = await ensureWorktree(db, { room, member: first!, git: fakeGit.ok });
  const b = await ensureWorktree(db, { room, member: second!, git: fakeGit.ok });
  assert.notEqual(a.path, b.path);
  assert.notEqual(a.branch, b.branch);
});

test('ensureWorktree is idempotent and never re-adds an existing checkout', async () => {
  // Second call with a git that fails every command still returns the row.
  const again = await ensureWorktree(db, { room, member, git: fakeGit.failing });
  assert.deepEqual(again, first);
});

test('a renamed member keeps the worktree it already has', async () => {
  const before = await ensureWorktree(db, { room, member, git: fakeGit.ok });
  renameAgent(db, member.agentId, 'Ada');
  const after = await ensureWorktree(db,
    { room, member: roomMembers(db, room.id)[0]!, git: fakeGit.ok });
  assert.equal(after.path, before.path);
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/worktrees.test.ts`
Expected: FAIL — `slugFor` is not a function.

- [ ] **Step 3: Implement `src/worktrees.ts` and extend `src/db.ts`**

`slugFor` lowercases, replaces every run of characters outside `[a-z0-9]` with `-`, collapses and trims dashes, strips any remaining `.` segment, and returns `member` for an empty result. It must never produce `..`, a leading `-` or `.`, or a `.lock` suffix, because git rejects all three as branch components.

`ensureWorktree`: return the existing row when its directory is still present. Otherwise `assertRepo(room.projectPath)`; append `.quorum/` to `<project>/.git/info/exclude` if that line is absent, so the checkout never shows up as untracked in the human's own repository and the human's tracked `.gitignore` is not edited; pick the first unused `<slug>` (then `<slug>-2`, `-3`) against the `worktrees` table; then `git worktree add -B quorum/<slug> <project>/.quorum/worktrees/<slug> <integration>` where `<integration>` is `currentBranch(room.projectPath)`. If a row exists but its directory is gone, run `worktree prune` first and re-add. Insert the row only after git succeeds — a row pointing at a checkout that was never made is worse than no row.

`refreshWorktree` runs `reset --hard <integration>` *inside the worktree* after that member's work has merged: its commits are already in the integration branch, so the branch is moved up rather than the checkout being thrown away and re-made. `removeWorktree` runs `worktree remove --force` and `branch -D quorum/<slug>`, tolerating either already being gone, then deletes the row — abandonment, the other half of the lifecycle the spec leaves to the builder.

- [ ] **Step 4: Write the integration test against a real repository**

```ts
// Review Focus 1
test('a project folder that is not a repo, or has no commits, fails by name', async () => {
  await assert.rejects(() => ensureWorktree(db, { room: roomAt(await tempDir()), member }),
    /not a git repository/);
  await assert.rejects(() => ensureWorktree(db, { room: roomAt(await emptyRepo()), member }),
    /no commits yet/);
});

test('a real worktree is a full checkout on its own branch and leaves the project clean', async () => {
  const repo = await tempRepo();
  const wt = await ensureWorktree(db, { room: roomAt(repo), member });
  assert.ok(fs.existsSync(path.join(wt.path, 'a.txt')), 'a full checkout, not an empty folder');
  assert.equal(await currentBranch(wt.path), 'quorum/nadia');
  // Review Focus 1: the human's own repository must not gain untracked files.
  assert.equal(await git(repo, ['status', '--porcelain']), '');
});

test('a merged member branch is moved up to the integration head, keeping the checkout', async () => {
  // commit in the worktree, merge into the project, then refresh
  assert.equal(await git(wt.path, ['rev-parse', 'HEAD']), await git(repo, ['rev-parse', 'HEAD']));
  assert.ok(fs.existsSync(wt.path));
});

test('removeWorktree deletes the checkout, the branch and the row', async () => {
  await removeWorktree(db, { room, agentId: member.agentId });
  assert.equal(fs.existsSync(wt.path), false);
  assert.equal(getWorktree(db, room.id, member.agentId), null);
  await assert.rejects(() => git(repo, ['rev-parse', '--verify', wt.branch]));
});
```

- [ ] **Step 5: Run both tests and confirm they pass**

Run: `node --test tests/worktrees.test.ts tests/worktrees.integration.test.ts`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/worktrees.ts src/db.ts tests/worktrees.test.ts tests/worktrees.integration.test.ts
git commit -m "feat: a git worktree per member, keyed by agent id"
```

---

### Task 3: Artifacts and the state machine

**Files:**
- Create: `src/artifacts.ts`
- Modify: `src/db.ts` — add the `artifacts` table to `SCHEMA`
- Test: `tests/artifacts.test.ts`

**Interfaces:**
- Consumes: plan 1's schema.
- Produces: `type ArtifactState = 'draft' | 'proposed' | 'under_review' | 'voted' | 'approved' | 'merged' | 'rejected' | 'rework' | 'escalated'`; `type Artifact = { id: number; roomId: number; title: string; proposerAgentId: number | null; gitRef: string | null; branch: string | null; diff: string; state: ArtifactState; cycles: number; createdAt: string; updatedAt: string }`; `LEGAL: Record<ArtifactState, readonly ArtifactState[]>`; `createArtifact(db, input: { roomId: number; title: string; diff: string; proposerAgentId?: number | null; gitRef?: string | null; branch?: string | null }): Artifact`; `getArtifact(db, id: number): Artifact | null`; `listArtifacts(db, roomId: number): Artifact[]`; `transition(db, id: number, to: ArtifactState): Artifact`; `bumpCycle(db, id: number): Artifact`; `blockedMembers(db, roomId: number): { agentId: number; artifactId: number; reason: string }[]`.

New table: `artifacts(id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL REFERENCES rooms(id), title TEXT NOT NULL, proposer_agent_id INTEGER REFERENCES agents(id), git_ref TEXT, branch TEXT, diff TEXT NOT NULL, state TEXT NOT NULL, cycles INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`.

- [ ] **Step 1: Write the failing test**

```ts
test('an artifact starts as a draft and walks the happy path to merged', () => {
  const a = createArtifact(db, { roomId, title: 'cap the diff', diff: 'diff --git a/x b/x' });
  assert.equal(a.state, 'draft');
  assert.equal(a.cycles, 0);
  for (const to of ['proposed', 'under_review', 'voted', 'approved', 'merged'] as const) {
    assert.equal(transition(db, a.id, to).state, to);
  }
});

test('an illegal move is refused by name and changes nothing', () => {
  const a = createArtifact(db, { roomId, title: 't', diff: 'd' });
  assert.throws(() => transition(db, a.id, 'merged'), /draft.*merged/);
  assert.equal(getArtifact(db, a.id)!.state, 'draft');
});

test('a rejected change can be reworked and re-proposed, and merged is terminal', () => {
  assert.deepEqual([...LEGAL.rejected], ['rework', 'approved', 'escalated']);
  assert.deepEqual([...LEGAL.merged], []);
  assert.deepEqual([...LEGAL.rework], ['proposed']);
});

test('a rejected artifact blocks its proposer, and nothing else does', () => {
  const a = createArtifact(db, { roomId, title: 't', diff: 'd', proposerAgentId: 7 });
  transition(db, a.id, 'proposed'); transition(db, a.id, 'under_review');
  transition(db, a.id, 'voted');
  assert.deepEqual(blockedMembers(db, roomId), []);
  transition(db, a.id, 'rejected');
  assert.deepEqual(blockedMembers(db, roomId).map(b => b.agentId), [7]);
  transition(db, a.id, 'rework');
  assert.deepEqual(blockedMembers(db, roomId), []);
});

test('an escalated artifact does not block, because the room has handed it to the human', () => {
  // escalation stops the automatic cycle; gagging the proposer would also stop
  // the human conferring with it about the thing that was escalated.
  assert.deepEqual(blockedMembers(db, roomId), []);
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/artifacts.test.ts`
Expected: FAIL — `createArtifact` is not a function.

- [ ] **Step 3: Implement `src/artifacts.ts` and extend `src/db.ts`**

`LEGAL`, exactly: `draft → [proposed]`; `proposed → [under_review]`; `under_review → [voted]`; `voted → [approved, rejected]`; `approved → [merged, rejected]` (an approved change whose merge conflicts goes back); `rejected → [rework, approved, escalated]` (`approved` is the human's override); `rework → [proposed]`; `escalated → [proposed, approved, rejected]`; `merged → []`.

`transition` throws `Error('an artifact cannot go from <from> to <to>')` for anything not in `LEGAL`, and sets `updated_at`. `blockedMembers` selects artifacts in state `rejected` with a non-null proposer, with reason `'has a rejected change waiting for rework: <title>'`. The binding mechanism is this query plus Task 8's use of it — never a sentence in a prompt asking a member to respect a vote.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/artifacts.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/artifacts.ts src/db.ts tests/artifacts.test.ts
git commit -m "feat: artifacts as first-class entities with a guarded state machine"
```

---

### Task 4: Polls, votes and the decision record

**Files:**
- Create: `src/polls.ts`
- Modify: `src/db.ts` — add the `polls` and `votes` tables to `SCHEMA`
- Test: `tests/polls.test.ts`

**Interfaces:**
- Consumes: `Artifact`, `getArtifact` (Task 3).
- Produces: `APPROVE = 'approve'`, `REJECT = 'reject'`, `ABSTAIN = 'abstain'`; `type Poll = { id: number; roomId: number; artifactId: number | null; question: string; options: string[]; cycle: number; state: 'open' | 'closed'; outcome: string | null; humanChoice: string | null; humanReason: string | null; closedAt: string | null; createdAt: string }`; `type Vote = { pollId: number; agentId: number | null; voter: string; model: string; choice: string; reasoning: string; createdAt: string }`; `type Decision = { poll: Poll; votes: Vote[]; artifact: Artifact | null; memberTally: Record<string, number> }`; `normaliseChoice(raw: string | null | undefined, options?: string[]): string | null`; `openPoll(db, input: { roomId: number; artifactId?: number | null; question: string; options?: string[]; cycle?: number }): Poll`; `castVote(db, input: { pollId: number; agentId: number | null; voter: string; model: string; choice: string | null; reasoning: string }): Vote`; `pollVotes(db, pollId: number): Vote[]`; `tally(db, pollId: number): Record<string, number>`; `memberOutcome(db, pollId: number): 'approve' | 'reject'`; `closePoll(db, input: { pollId: number; outcome: string; humanChoice?: string | null; humanReason?: string | null }): Poll`; `searchDecisions(db, input: { roomId?: number; query?: string; limit?: number }): Decision[]`.

New tables: `polls(id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL REFERENCES rooms(id), artifact_id INTEGER REFERENCES artifacts(id), question TEXT NOT NULL, options TEXT NOT NULL, cycle INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, outcome TEXT, human_choice TEXT, human_reason TEXT, closed_at TEXT, created_at TEXT NOT NULL)`; `votes(id INTEGER PRIMARY KEY, poll_id INTEGER NOT NULL REFERENCES polls(id), agent_id INTEGER REFERENCES agents(id), voter TEXT NOT NULL, model TEXT NOT NULL, choice TEXT NOT NULL, reasoning TEXT NOT NULL, created_at TEXT NOT NULL)`.

`voter` and `model` are stored *as they were at the time of the vote*, alongside the `agent_id`. The spec requires the record to say which model each member was running; pinning it to the current registry row would rewrite history the next time the human re-pins a member's model.

- [ ] **Step 1: Write the failing test**

```ts
// Review Focus 4
test('a missing, empty or unrecognised vote becomes abstain rather than a guess', () => {
  assert.equal(normaliseChoice('Approve'), APPROVE);
  assert.equal(normaliseChoice('  LGTM '), APPROVE);
  assert.equal(normaliseChoice('reject'), REJECT);
  assert.equal(normaliseChoice('no'), REJECT);
  assert.equal(normaliseChoice(null), null);
  assert.equal(normaliseChoice('maybe later'), null);
  const v = castVote(db, { pollId, agentId: 1, voter: 'Nadia', model: 'sonnet-5-5',
    choice: 'maybe later', reasoning: 'unsure' });
  assert.equal(v.choice, ABSTAIN);
});

// Review Focus 4
test('a tie and an all-abstain poll both come out as reject, never approval', () => {
  vote('Nadia', APPROVE); vote('Ada', REJECT);
  assert.equal(memberOutcome(db, pollId), REJECT);
  assert.equal(memberOutcome(db, abstainOnlyPollId), REJECT);
  assert.equal(memberOutcome(db, emptyPollId), REJECT);
});

test('the tally counts every choice and the majority of non-abstentions decides', () => {
  vote('Nadia', APPROVE); vote('Ada', APPROVE); vote('Rex', ABSTAIN);
  assert.deepEqual(tally(db, pollId), { approve: 2, abstain: 1 });
  assert.equal(memberOutcome(db, pollId), APPROVE);
});

test('the human decision is stored beside the member tally, not inside it', () => {
  vote('Nadia', REJECT);
  const closed = closePoll(db, { pollId, outcome: 'merged by override',
    humanChoice: APPROVE, humanReason: 'ships today' });
  assert.equal(closed.humanChoice, APPROVE);
  assert.deepEqual(tally(db, pollId), { reject: 1 });
  const [d] = searchDecisions(db, { roomId });
  assert.equal(d!.memberTally.reject, 1);
  assert.equal(d!.poll.humanChoice, APPROVE);
});

test('a vote records the name and model as they were, and a rename does not rewrite it', () => {
  vote('Nadia', APPROVE, 'sonnet-5-5');
  renameAgent(db, agentId, 'Ada');
  assert.equal(pollVotes(db, pollId)[0]!.voter, 'Nadia');
  assert.equal(pollVotes(db, pollId)[0]!.model, 'sonnet-5-5');
});

test('decisions are searchable by question, by reasoning and by artifact title', () => {
  assert.equal(searchDecisions(db, { query: 'entropy' }).length, 1);
  assert.equal(searchDecisions(db, { query: 'nothing here' }).length, 0);
  assert.deepEqual(searchDecisions(db, {}).map(d => d.poll.id), [second, first]);  // newest first
});

test('only closed polls are decisions', () => {
  openPoll(db, { roomId, question: 'still open?' });
  assert.ok(searchDecisions(db, { roomId }).every(d => d.poll.state === 'closed'));
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/polls.test.ts`
Expected: FAIL — `openPoll` is not a function.

- [ ] **Step 3: Implement `src/polls.ts` and extend `src/db.ts`**

`options` defaults to `[APPROVE, REJECT]` and is stored as JSON. `normaliseChoice` trims, lowercases, matches an option exactly, then falls back to a fixed synonym map — `approve`: `yes`, `lgtm`, `ship`, `approved`; `reject`: `no`, `block`, `changes`, `rejected` — and returns `null` for anything else. `castVote` stores `ABSTAIN` when `normaliseChoice` returns `null`, so an unreadable vote is recorded as a real abstention rather than being dropped or guessed at.

`memberOutcome` returns `APPROVE` only when `approve` votes strictly outnumber `reject` votes; a tie, an all-abstain poll and a poll with no votes at all are `REJECT`. This is the constraint that keeps the spec's "polls bind" from degrading into "a quiet room merges things".

`searchDecisions` returns closed polls newest first with their votes and artifact attached, filtering with `LIKE '%q%'` over the question, any vote's reasoning and the artifact title, with a default `limit` of 50.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/polls.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/polls.ts src/db.ts tests/polls.test.ts
git commit -m "feat: polls, abstentions and a searchable decision record"
```

---
### Task 5: Write-enabled turns in the engine adapters

**Files:**
- Modify: `src/engines/types.ts` — add `write?: boolean` to `RunArgs`
- Modify: `src/engines/claude.ts`, `src/engines/codex.ts` — branch `argv` on it
- Test: `tests/engines/claude.test.ts`, `tests/engines/codex.test.ts` (add cases)

**Interfaces:**
- Consumes: `RunArgs`, `EngineAdapter` (plan 1).
- Produces: no new exports. `RunArgs` becomes `{ prompt: string; cwd: string; model: string; write?: boolean }`.

`write` is optional and defaults to false, so every existing call site and test keeps its meaning and read-only stays the default. A member gets write tools only when a caller asks for them.

- [ ] **Step 1: Write the failing tests**

```ts
// in tests/engines/claude.test.ts
test('a read-only claude turn gets no editing tools', () => {
  const a = claudeEngine.argv({ prompt: 'hi', cwd: '/tmp/x', model: 'sonnet-5-5' });
  const tools = a[a.indexOf('--allowed-tools') + 1]!;
  assert.equal(tools, 'Read,Grep,Glob');
  assert.ok(!/Edit|Write|Bash/.test(tools));
});

test('a write turn gets editing tools and is still stripped and model-pinned', () => {
  const a = claudeEngine.argv({ prompt: 'hi', cwd: '/tmp/wt', model: 'sonnet-5-5', write: true });
  const tools = a[a.indexOf('--allowed-tools') + 1]!;
  for (const tool of ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash']) {
    assert.ok(tools.split(',').includes(tool), `missing ${tool}`);
  }
  assert.ok(a.includes('--strict-mcp-config'));
  assert.deepEqual(a.slice(a.indexOf('--add-dir'), a.indexOf('--add-dir') + 2),
    ['--add-dir', '/tmp/wt']);
  assert.ok(!a.includes('--dangerously-skip-permissions'));
});

// in tests/engines/codex.test.ts
test('codex sandboxes read-only by default and workspace-write only when asked', () => {
  const read = codexEngine.argv({ prompt: 'hi', cwd: '/tmp/x', model: 'gpt-5-codex' });
  assert.deepEqual(read.slice(read.indexOf('--sandbox'), read.indexOf('--sandbox') + 2),
    ['--sandbox', 'read-only']);
  const write = codexEngine.argv({ prompt: 'hi', cwd: '/tmp/wt', model: 'gpt-5-codex', write: true });
  assert.deepEqual(write.slice(write.indexOf('--sandbox'), write.indexOf('--sandbox') + 2),
    ['--sandbox', 'workspace-write']);
  assert.deepEqual(write.slice(write.indexOf('-C'), write.indexOf('-C') + 2), ['-C', '/tmp/wt']);
  assert.ok(!write.includes('--dangerously-bypass-approvals-and-sandbox'));
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `node --test tests/engines/`
Expected: FAIL — the read-only turn still gets whatever the current single branch returns, and `write: true` is not a known property.

- [ ] **Step 3: Implement the branch in both adapters**

Claude: `--allowed-tools` becomes `Read,Grep,Glob,Edit,Write,Bash` when `write` is true, and `--permission-mode acceptEdits` is added so the listed tools run without a prompt in a non-interactive process. Codex: `--sandbox workspace-write` instead of `read-only`. Neither adapter ever passes a flag that disables the sandbox or skips permissions altogether: the sandbox is what confines a writing member to the directory it was given, which is the whole basis of the worktree model.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `node --test tests/engines/`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/engines/ tests/engines/
git commit -m "feat: write-enabled turns confined to the directory they are given"
```

---

### Task 6: Turn execution for worktrees, votes and threading

**Files:**
- Modify: `src/turn.ts` — add `cwd`, `write` and `voteOptions` to the input; validate `replyTo`
- Modify: `src/reply.ts` — add `VOTE_REPROMPT`
- Modify: `src/transcript.ts` — add `messageExists`
- Test: `tests/turn.test.ts` (add cases), `tests/transcript.test.ts` (add a case)

**Interfaces:**
- Consumes: `normaliseChoice` (Task 4).
- Produces: `runTurn`'s input gains `cwd?: string` (defaults to `room.projectPath`), `write?: boolean` (defaults to false) and `voteOptions?: string[]`; `VOTE_REPROMPT: string` in `src/reply.ts`; `messageExists(db, roomId: number, id: number): boolean` in `src/transcript.ts`.

`TurnOutcome` is unchanged. A turn that was asked for a vote and did not give a readable one still returns `status: 'ok'` with its prose posted; Task 7 maps the unreadable vote to an abstention, because that is a poll decision, not a turn failure.

- [ ] **Step 1: Write the failing tests**

```ts
test('a turn runs in the cwd it was given, not the room project folder', async () => {
  const spawn = recordingSpawn(okStdout);
  await runTurn(db, { ...base, cwd: '/tmp/worktree', spawn });
  assert.equal(spawn.calls[0]!.options.cwd, '/tmp/worktree');
});

test('write is passed through to the adapter, and is false unless asked for', async () => {
  const engine = recordingEngine(okStdout);
  await runTurn(db, { ...base, engines: { codex: engine } });
  assert.equal(engine.args[0]!.write, undefined);
  await runTurn(db, { ...base, write: true, engines: { codex: engine } });
  assert.equal(engine.args[1]!.write, true);
});

// Review Focus 4
test('a reply with no usable vote is retried once with the vote re-prompt, then posted', async () => {
  const spawn = fakeSpawnSequence([blockWithNullVote, blockWithNullVote]);
  const out = await runTurn(db, { ...base, voteOptions: ['approve', 'reject'], spawn });
  assert.equal(spawn.calls.length, 2);
  assert.ok(spawn.calls[1]!.stdin.includes(VOTE_REPROMPT));
  assert.equal(out.status, 'ok');
  assert.ok(out.message, 'the prose is still posted');
  assert.equal(normaliseChoice(out.data!.vote, ['approve', 'reject']), null);
});

test('a usable vote is not retried, and a vote is only required when options are given', async () => {
  const withVote = fakeSpawnSequence([blockWithApprove]);
  await runTurn(db, { ...base, voteOptions: ['approve', 'reject'], spawn: withVote });
  assert.equal(withVote.calls.length, 1);
  const noOptions = fakeSpawnSequence([blockWithNullVote]);
  await runTurn(db, { ...base, spawn: noOptions });
  assert.equal(noOptions.calls.length, 1);
});

// Review Focus 5
test('a replyTo that is not a message in this room is dropped, not stored', async () => {
  const other = appendMessage(db, { roomId: otherRoomId, author: 'dillan', text: 'elsewhere' });
  const out = await runTurn(db, { ...base, spawn: fakeSpawn(replyingTo(other.id)) });
  assert.equal(out.message!.replyTo, null);
  const absurd = await runTurn(db, { ...base, spawn: fakeSpawn(replyingTo(999999)) });
  assert.equal(absurd.message!.replyTo, null);
});

test('a replyTo naming a real message in this room is kept', async () => {
  const mine = appendMessage(db, { roomId, author: 'dillan', text: 'question' });
  const out = await runTurn(db, { ...base, spawn: fakeSpawn(replyingTo(mine.id)) });
  assert.equal(out.message!.replyTo, mine.id);
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `node --test tests/turn.test.ts`
Expected: FAIL — `cwd` is not a known property, and the out-of-room `replyTo` is stored verbatim.

- [ ] **Step 3: Implement the changes**

`runTurn` resolves `const cwd = input.cwd ?? room.projectPath` and uses it for both `engine.argv` and the spawn options, and passes `write` straight through to `engine.argv`. The retry condition widens from "no metadata block" to "no metadata block, **or** a vote was required and `normaliseChoice(data.vote, voteOptions)` is null", appending `STRICTER_REPROMPT` in the first case and `VOTE_REPROMPT` in the second. The retry budget stays at exactly one, for the reason the spec gives: a retry costs a full preamble.

`replyTo` is passed to `appendMessage` only when `messageExists(db, room.id, replyTo)`; otherwise it is dropped silently. Silently because a member inventing an id is a formatting slip, not something the human needs told — and because an unvalidated `reply_to` lets a member attach its words to any message in the database once threading is rendered.

`messageExists` is a `SELECT 1 ... LIMIT 1` scoped to the room. `VOTE_REPROMPT` lives beside `STRICTER_REPROMPT` in `src/reply.ts`, restates only that `vote` must be one of the poll's options spelled exactly, and gives the literal block as an example.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `node --test tests/turn.test.ts tests/transcript.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/turn.ts src/reply.ts src/transcript.ts tests/turn.test.ts tests/transcript.test.ts
git commit -m "feat: turns in a worktree, with votes and validated threading"
```

---

### Task 7: The review orchestrator

**Files:**
- Create: `src/review.ts`
- Modify: `src/budget.ts` — move `turnsToday` here from `src/router.ts`
- Modify: `src/router.ts` — import `turnsToday` from `src/budget.ts`
- Test: `tests/review.test.ts`

**Interfaces:**
- Consumes: `diffRef`, `mergeBranch`, `isClean`, `GitFn` (Task 1); `ensureWorktree`, `refreshWorktree` (Task 2); all of Task 3 and Task 4; `runTurn` (Task 6); `Deps`, `RoomEvent`, `RouteResult` (plan 1 `src/router.ts`, type-only); `newRound`, `admitTurn`, `spend`, `turnsToday` (Task 7's `src/budget.ts`); `listRooms`, `roomMembers` (plan 1 `src/rooms.ts`).
- Produces: `DEFAULT_MAX_CYCLES = 2`; `type ReviewDeps = Deps & { git?: GitFn; maxCycles?: number }`; `type ReviewResult = { artifact: Artifact; polls: Poll[]; turns: TurnOutcome[]; notices: string[] }`; `type CommandResult = RouteResult & { review: ReviewResult | null }`; `parseCommand(text: string): { name: 'review'; arg: string } | null`; `handleCommand(db, input: { roomId: number; author: string; text: string; deps: ReviewDeps }): Promise<CommandResult>`; `proposeArtifact(db, input: { roomId: number; title: string; ref?: string | null; diff?: string | null; proposerAgentId?: number | null; git?: GitFn }): Promise<Artifact>`; `runReview(db, input: { roomId: number; artifactId: number; deps: ReviewDeps }): Promise<ReviewResult>`; `humanDecision(db, input: { pollId: number; choice: string; reason?: string; deps: ReviewDeps }): Promise<ReviewResult>`; `REVIEW_INSTRUCTION: string`; `reworkInstruction(input: { objections: string[]; branch: string; path: string }): string`.

`RoomEvent` gains two members in `src/router.ts`: `{ type: 'artifact'; artifact: Artifact }` and `{ type: 'poll'; poll: Poll }`. The server already forwards every event type to SSE without knowing what they are.

`turnsToday` moves to `src/budget.ts` because a review needs it too and it is a budget query; the import direction then stays one-way, `review → budget`, with nothing importing `review` except the server.

- [ ] **Step 1: Write the failing test**

```ts
test('a review runs one turn per reviewer, excluding the proposer, and folds in the vote', async () => {
  const res = await runReview(db, { roomId, artifactId, deps: approvingDeps });
  assert.deepEqual(res.turns.map(t => t.message!.author).sort(), ['Ada', 'Rex']);
  assert.equal(res.polls.length, 1);
  assert.deepEqual(tally(db, res.polls[0]!.id), { approve: 2 });
  assert.ok(approvingDeps.spawn.calls.every(c => c.stdin.includes(REVIEW_INSTRUCTION)));
});

test('an approved artifact merges into the integration tree and the poll closes merged', async () => {
  const res = await runReview(db, { roomId, artifactId, deps: approvingDeps });
  assert.equal(res.artifact.state, 'merged');
  assert.match(res.polls[0]!.outcome!, /merged/);
  assert.ok(gitCalls(approvingDeps).some(c => c.args[0] === 'merge'));
});

// Review Focus 2
test('a merge conflict sends the artifact back as rework with the conflict as the objection', async () => {
  const res = await runReview(db, { roomId, artifactId, deps: conflictingDeps });
  assert.ok(reworkPrompt(conflictingDeps).includes('Merge conflict in a.txt'));
  assert.ok(gitCalls(conflictingDeps).some(c => c.args.join(' ') === 'merge --abort'));
});

// Review Focus 2
test('a dirty integration tree refuses the merge and escalates rather than forcing it', async () => {
  const res = await runReview(db, { roomId, artifactId, deps: dirtyTreeDeps });
  assert.equal(res.artifact.state, 'escalated');
  assert.ok(res.notices.some(n => /uncommitted changes/.test(n)));
  assert.ok(!gitCalls(dirtyTreeDeps).some(c => c.args[0] === 'merge'));
});

test('a rejection reworks the proposer in its own worktree and re-votes by itself', async () => {
  const res = await runReview(db, { roomId, artifactId, deps: rejectThenApproveDeps });
  assert.equal(res.polls.length, 2, 'the re-vote ran without being asked for');
  assert.equal(res.artifact.state, 'merged');
  const rework = rejectThenApproveDeps.spawn.calls.find(c => c.write);
  assert.equal(rework!.options.cwd, worktreePath);
  assert.ok(rework!.stdin.includes('the diff ignores the empty case'), 'the objection travels');
});

test('the re-vote cycle cap stops the loop and escalates to the human', async () => {
  const res = await runReview(db, { roomId, artifactId,
    deps: { ...alwaysRejectDeps, maxCycles: 2 } });
  assert.equal(res.polls.length, 3, 'the first vote plus two re-votes');
  assert.equal(res.artifact.state, 'escalated');
  assert.ok(res.notices.some(n => /escalat/i.test(n)));
});

// Review Focus 4
test('an all-abstain review does not merge, and each abstention is surfaced', async () => {
  const res = await runReview(db, { roomId, artifactId, deps: abstainingDeps });
  assert.notEqual(res.artifact.state, 'merged');
  assert.deepEqual(tally(db, res.polls[0]!.id), { abstain: 2 });
  assert.ok(res.notices.some(n => /abstain/i.test(n)));
});

test('a room with no reviewers escalates instead of approving itself', async () => {
  const res = await runReview(db, { roomId: soloRoomId, artifactId: soloArtifactId, deps });
  assert.equal(res.artifact.state, 'escalated');
  assert.ok(res.notices.some(n => /no other member/.test(n)));
  assert.equal(deps.spawn.calls.length, 0, 'no turns were spent');
});

test('the round budget bounds a review, and a refusal escalates with its reason', async () => {
  const res = await runReview(db, { roomId, artifactId,
    deps: { ...approvingDeps, limits: { ...DEFAULT_LIMITS, maxRoundTurns: 1 } } });
  assert.equal(res.turns.length, 1);
  assert.equal(res.artifact.state, 'escalated');
  assert.ok(res.notices.some(n => /round turn budget/.test(n)));
});

test('two reviews merging at once do not interleave their git commands', async () => {
  await Promise.all([runReview(db, first), runReview(db, second)]);
  assert.ok(noInterleavedMerge(sharedGit.calls), 'merges are serialised');
});

test('the human override merges a rejected artifact and is recorded as the human decision', async () => {
  const res = await humanDecision(db, { pollId, choice: 'approve', reason: 'ships today', deps });
  assert.equal(res.artifact.state, 'merged');
  const [d] = searchDecisions(db, { roomId });
  assert.equal(d!.poll.humanChoice, 'approve');
  assert.equal(d!.memberTally.reject, 2, 'the tally still shows the room rejected it');
});

test('/review <ref> posts the human message, builds the artifact and runs the round', async () => {
  assert.deepEqual(parseCommand('/review feature-x'), { name: 'review', arg: 'feature-x' });
  assert.equal(parseCommand('review this for me'), null);
  const res = await handleCommand(db, { roomId, author: 'dillan',
    text: '/review feature-x', deps: approvingDeps });
  assert.equal(res.message.text, '/review feature-x');
  assert.equal(res.review!.artifact.gitRef, 'feature-x');
  assert.match(res.review!.artifact.diff, /^diff --git/m);
});

test('an artifact with no branch is approved but says plainly that nothing was merged', async () => {
  const res = await runReview(db, { roomId, artifactId: pastedDiffId, deps: approvingDeps });
  assert.equal(res.artifact.state, 'approved');
  assert.match(res.polls[0]!.outcome!, /no branch to merge/);
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/review.test.ts`
Expected: FAIL — module `../src/review.ts` not found.

- [ ] **Step 3: Implement `src/review.ts`**

`proposeArtifact` builds the diff: from `ref` via `diffRef(room.projectPath, ref)`; from a proposing member's worktree branch via `diffRef(room.projectPath, worktree.branch)` with `branch` recorded; or from a pasted `diff` as given. It throws when the resolved diff is empty — a review of nothing costs a turn per member and decides nothing. The artifact is created `draft` and transitioned to `proposed`.

`runReview`, in order:

1. `transition(artifact, 'under_review')`. Reviewers are `roomMembers` minus the proposer; none means `transition(..., 'escalated')` plus the notice `'no other member can review this; it is yours to decide'` and return, spending no turns.
2. `openPoll` with question `Approve "<title>"?`, options `[APPROVE, REJECT]`, `cycle = artifact.cycles`.
3. Run reviewers through `runTurn` in parallel batches of `fanOut`, read-only, `cwd = room.projectPath`, `artifact = artifact.diff`, `instruction = REVIEW_INSTRUCTION`, `voteOptions = poll.options`. Each turn is gated by `admitTurn(round, turnsToday(db, roomId) + reserved, limits)`; a refusal notices its reason, escalates the artifact and ends the review there, because a review that silently ran only half its reviewers would be tallied as though the room had spoken.
4. `castVote` per reviewer with `voter`/`model` taken from the member as it is now, and `reasoning` = the first 300 characters of its prose. `normaliseChoice` returning null is recorded as `ABSTAIN` and noticed as `'@X did not give a readable vote, recorded as abstain'`.
5. `transition(..., 'voted')`, then `memberOutcome`.
6. **Approve:** `transition(..., 'approved')`. With no `branch`, `closePoll(outcome: 'approved; no branch to merge')` and stop. With one, take the room's merge lock and: refuse when `isClean(room.projectPath)` is false — notice `'the project folder has uncommitted changes, so nothing was merged'`, escalate, close the poll with that outcome; otherwise `mergeBranch`. Merged → `transition(..., 'merged')`, `refreshWorktree`, `closePoll(outcome: 'merged <branch> into <integration>')`. Conflicted → `transition(..., 'rejected')` and fall into the rework path with the conflict text as the only objection.
7. **Reject:** `closePoll(outcome: 'rejected')`. If `artifact.cycles >= (deps.maxCycles ?? DEFAULT_MAX_CYCLES)`, `transition(..., 'escalated')`, notice `'rejected <n> times; escalating to you'`, stop. Otherwise `transition(..., 'rejected')`, `ensureWorktree` for the proposer, run **one** write-enabled turn with `cwd` set to that worktree and `reworkInstruction({ objections, branch, path })`, `bumpCycle`, `transition(..., 'rework')` then `'proposed'`, rebuild the diff from the branch, and call `runReview` again. The cap is what keeps an automatic re-vote from being an unbounded loop, which the spec lists as an anti-goal.

Objections are the `reasoning` of every `REJECT` vote in the poll that just closed, or the conflict text when the merge failed.

`humanDecision` closes the poll with `humanChoice` and `humanReason` set, leaving the member tally untouched, then drives the same merge path for `approve` or the same rework path for `reject`. The human's choice overrides the tally and is stored beside it, never folded into it.

Every state change emits `{ type: 'artifact' }` and every poll change `{ type: 'poll' }` through `deps.onEvent`, so a human watching sees a round unfold instead of waiting a minute for one response.

`REVIEW_INSTRUCTION` is fixed copy: you are reviewing the artifact above; say concretely what is wrong with it and what you would change; then vote **in this same reply** by setting `"vote"` to `"approve"` or `"reject"` in your json block; a reject must name what to change; there is no separate vote later, this is your one turn. The last clause is load-bearing — folding the vote into the final turn is what makes a review cost one turn per reviewer instead of two.

`reworkInstruction` renders the objections as a numbered list, names the branch and the worktree path, and says: edit files only inside that directory, commit to that branch, address every objection or say why it is wrong, and reply with what you changed.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/review.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/review.ts src/budget.ts src/router.ts tests/review.test.ts
git commit -m "feat: review rounds that merge, rework and re-vote on their own"
```

---

### Task 8: The router honours a rejection

**Files:**
- Modify: `src/router.ts` — filter blocked members out of every wave
- Test: `tests/router.test.ts` (add cases)

**Interfaces:**
- Consumes: `blockedMembers` (Task 3).
- Produces: no new exports. `postHumanMessage` refuses to route a turn to a member the artifact state machine has blocked.

This is where binding stops being a sentence in a prompt. The spec is explicit: *"Quorum enforces this by refusing to route other turns to that member, not by asking it nicely."*

- [ ] **Step 1: Write the failing test**

```ts
test('a member with a rejected change is refused turns, with the reason said out loud', async () => {
  const artifact = rejectedArtifactBy(db, nadia);
  const res = await postHumanMessage(db, { roomId, author: 'dillan',
    text: '@Nadia what about the other thing?', deps });
  assert.equal(res.turns.length, 0);
  assert.ok(res.notices.some(n => /Nadia/.test(n) && /rework/.test(n)));
  assert.equal(deps.spawn.calls.length, 0, 'no turn was spent');
});

test('the block is per member: everyone else still answers', async () => {
  rejectedArtifactBy(db, nadia);
  const res = await postHumanMessage(db, { roomId, author: 'dillan',
    text: '@Nadia @Ada thoughts?', deps });
  assert.deepEqual(res.turns.map(t => t.message!.author), ['Ada']);
});

test('a blocked member is also skipped when another member tags it', async () => {
  rejectedArtifactBy(db, ada);
  const res = await postHumanMessage(db, { roomId, author: 'dillan',
    text: '@Nadia bring in Ada', deps: tagsAdaDeps });
  assert.deepEqual(res.turns.map(t => t.message!.author), ['Nadia']);
  assert.ok(res.notices.some(n => /Ada/.test(n) && /rework/.test(n)));
});

test('the block lifts once the artifact moves on', async () => {
  const artifact = rejectedArtifactBy(db, nadia);
  transition(db, artifact.id, 'rework');
  const res = await postHumanMessage(db, { roomId, author: 'dillan', text: '@Nadia again?', deps });
  assert.deepEqual(res.turns.map(t => t.message!.author), ['Nadia']);
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/router.test.ts`
Expected: FAIL — the blocked member takes its turn as normal.

- [ ] **Step 3: Implement the filter in `src/router.ts`**

Read `blockedMembers(db, roomId)` once per `postHumanMessage` call and filter every wave through it, including cascade waves, noticing `'@X ' + reason + ', so it is not taking other turns'` for each member skipped. A wave that empties out this way ends the cascade, exactly as a budget refusal does. The orchestrator's own rework turn calls `runTurn` directly and is deliberately not subject to this — that turn is the thing that lifts the block.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/router.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/router.ts tests/router.test.ts
git commit -m "feat: a rejected proposer is mechanically blocked from other turns"
```

---
### Task 9: HTTP endpoints for artifacts, reviews and decisions

**Files:**
- Modify: `src/server.ts`
- Test: `tests/server.test.ts` (add cases)

**Interfaces:**
- Consumes: Task 3, Task 4, Task 7; `roomMembers` (plan 1); `listWorktrees` (Task 2).
- Produces: new routes — `GET /api/rooms/:id/members`, `GET /api/rooms/:id/artifacts`, `POST /api/rooms/:id/artifacts`, `POST /api/artifacts/:id/review`, `GET /api/rooms/:id/decisions?q=`, `POST /api/polls/:id/decision`. `POST /api/rooms/:id/messages` now dispatches a leading `/review` through `handleCommand`.

`GET /api/rooms/:id/members` is the plan-1 deferral: the composer autocompletes from every registered agent because nothing exposed membership, so tagging offers names that cannot answer.

- [ ] **Step 1: Write the failing test**

```ts
test('a room exposes its own members, not the whole registry', async () => {
  const body = await get(`/api/rooms/${roomId}/members`);
  assert.deepEqual(body.map((m: any) => m.name), ['Nadia', 'Ada']);
  assert.ok((await get('/api/agents')).length > body.length);
});

test('posting an artifact returns it proposed, and reviewing it returns the outcome', async () => {
  const artifact = await post(`/api/rooms/${roomId}/artifacts`,
    { title: 'cap the diff', diff: 'diff --git a/x b/x\n+x' });
  assert.equal(artifact.state, 'proposed');
  const res = await post(`/api/artifacts/${artifact.id}/review`, {});
  assert.ok(['merged', 'approved', 'rejected', 'escalated'].includes(res.artifact.state));
  assert.ok(Array.isArray(res.notices));
});

test('an artifact with neither a diff nor a ref is a 400 carrying the reason', async () => {
  const res = await raw('POST', `/api/rooms/${roomId}/artifacts`, { title: 't' });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /diff|ref/);
});

test('a /review message goes through the orchestrator, not plain mention routing', async () => {
  const body = await post(`/api/rooms/${roomId}/messages`, { author: 'dillan', text: '/review HEAD' });
  assert.equal(body.message.text, '/review HEAD');
  assert.ok(body.review, 'the round ran');
});

test('decisions are listed and searchable, and an override posts back as the human decision', async () => {
  assert.ok((await get(`/api/rooms/${roomId}/decisions`)).length >= 1);
  assert.equal((await get(`/api/rooms/${roomId}/decisions?q=zzznothing`)).length, 0);
  const out = await post(`/api/polls/${pollId}/decision`, { choice: 'approve', reason: 'ships today' });
  assert.equal(out.artifact.state, 'merged');
});

test('the stream carries artifact and poll events as well as messages', async () => {
  const seen = sseEvents(`${base}/api/rooms/${roomId}/stream`, 3);
  await post(`/api/artifacts/${artifactId}/review`, {});
  const types = new Set((await seen).map(e => e.type));
  assert.ok(types.has('artifact'));
  assert.ok(types.has('poll'));
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/server.test.ts`
Expected: FAIL — 404 on `/api/rooms/:id/members`.

- [ ] **Step 3: Implement the routes in `src/server.ts`**

Each route follows the shape already there: parse the path into parts, read a capped JSON body, let a thrown domain `Error` become a `400` with `{ error: message }`. The existing cross-origin refusal already covers every new mutating route, and must keep doing so — a drive-by page that can POST a review spends the human's rate-limit allowance and runs write-enabled agent turns over their repository.

`POST /api/rooms/:id/artifacts` takes `{ title, diff?, ref?, proposerAgentId? }` and calls `proposeArtifact`. `POST /api/artifacts/:id/review` calls `runReview` with the server's `withEvents` deps. `POST /api/polls/:id/decision` takes `{ choice, reason? }` and calls `humanDecision`. `GET /api/rooms/:id/decisions` passes `q` to `searchDecisions`. In the messages route, `parseCommand(text)` decides between `handleCommand` and `postHumanMessage`.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/server.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server.ts tests/server.test.ts
git commit -m "feat: endpoints for artifacts, reviews, decisions and membership"
```

---

### Task 10: The review and decision UI

**Files:**
- Modify: `ui/index.html`, `ui/app.js`, `ui/app.css`
- Test: `tests/ui.test.ts` (add cases)

**Interfaces:**
- Consumes: the Task 9 routes.
- Produces: three new pure exports from `ui/app.js` — `stateBadge(state)`, `voteSummary(decision)`, `threadLabel(message, byId)`. The room screen gains an artifact strip with a Review button, a poll panel showing every member's vote, reasoning and model with override buttons, and a decisions search; the composer autocompletes from room members; a reply renders under what it answers.

- [ ] **Step 1: Write the failing test**

```ts
test('every artifact state has a human label, so none renders blank', () => {
  for (const state of ['draft', 'proposed', 'under_review', 'voted', 'approved',
    'merged', 'rejected', 'rework', 'escalated']) {
    assert.ok(stateBadge(state).length > 0, state);
  }
  assert.equal(stateBadge('under_review'), 'under review');
  assert.equal(stateBadge('nonsense'), 'nonsense');
});

test('voteSummary shows the member tally and names an override separately', () => {
  const tallied = { poll: { humanChoice: null, outcome: 'merged' },
    memberTally: { approve: 2, reject: 1 } };
  assert.match(voteSummary(tallied), /2 approve/);
  assert.match(voteSummary(tallied), /1 reject/);
  assert.ok(!/override/i.test(voteSummary(tallied)));
  const overridden = { poll: { humanChoice: 'approve', outcome: 'merged by override' },
    memberTally: { reject: 2 } };
  assert.match(voteSummary(overridden), /2 reject/);
  assert.match(voteSummary(overridden), /override/i);
});

// the plan 1 deferral: reply_to was stored but never rendered
test('threadLabel quotes the message being answered, and is empty when there is none', () => {
  const byId = { 4: { author: 'dillan', text: 'should the diff be capped at 64KB or less?' } };
  assert.match(threadLabel({ replyTo: 4 }, byId), /dillan/);
  assert.ok(threadLabel({ replyTo: 4 }, byId).length <= 80, 'quoted, not reproduced');
  assert.equal(threadLabel({ replyTo: null }, byId), '');
  assert.equal(threadLabel({ replyTo: 999 }, byId), '');
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/ui.test.ts`
Expected: FAIL — `stateBadge` is not exported.

- [ ] **Step 3: Implement the UI changes**

The three new functions are pure and exported for the same reason plan 1's three are: they are testable in Node with no DOM. `stateBadge` maps a state to the words a human reads, passing an unknown state through unchanged rather than rendering an empty chip. `voteSummary` renders the tally as `"2 approve, 1 reject"` and appends `" — overridden by you: approve"` only when `poll.humanChoice` is set, which is the spec's requirement that an override be visible rather than hidden inside a total. `threadLabel` returns `"↳ @author: <first ~60 chars>…"` for a `replyTo` that resolves in the loaded transcript, and an empty string otherwise.

Wiring, behind the existing `typeof document !== 'undefined'` guard: fetch `/api/rooms/:id/members` on room open and use those names for `mentionsFor`, replacing `state.agents`; render the artifact strip from `/api/rooms/:id/artifacts` with a Review button per artifact in a reviewable state; render each closed poll with `voteSummary` plus one line per vote showing voter, model, choice and reasoning; offer Approve/Reject override buttons that POST to `/api/polls/:id/decision`; add a decisions search box bound to `?q=`; and handle the new `artifact` and `poll` SSE events by re-rendering those panels. No framework, no bundler, no CDN.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/ui.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add ui/ tests/ui.test.ts
git commit -m "feat: ui for artifacts, votes, overrides and threaded replies"
```

---

### Task 11: End-to-end verification against a real repository

**Files:**
- Create: `tests/review.integration.test.ts`
- Modify: `README.md`
- Test: this task is the test, plus the manual run in Step 3.

**Interfaces:**
- Consumes: everything.
- Produces: nothing in code. The deliverable is evidence that the loop works against real git, and a README a stranger can follow.

The whole of Task 7's test suite injects a fake `git`. Plan 1 learned what that gap costs: three defects lived in the equivalent gap in `spawn` until an integration test drove the real one. This task drives the real `git` CLI, with real worktrees and real merges, and only the agent CLIs faked.

- [ ] **Step 1: Write the end-to-end test**

```ts
// Real git, real worktrees, real merges. Only the agent CLIs are faked: the
// fake writes a file inside the worktree it was given and commits it, which
// is what a proposing member actually does.
test('a member proposal is reviewed, approved and merged into the integration tree', async () => {
  const repo = await tempRepo();
  const { db, room, nadia } = await roomOver(repo, ['Nadia', 'Ada', 'Rex']);
  const wt = await ensureWorktree(db, { room, member: nadia });
  await writeAndCommit(wt.path, 'feature.txt', 'hello from Nadia');

  const artifact = await proposeArtifact(db, { roomId: room.id, title: 'add feature.txt',
    proposerAgentId: nadia.agentId });
  const res = await runReview(db, { roomId: room.id, artifactId: artifact.id,
    deps: { engines: approving, spawn: approvingSpawn } });

  assert.equal(res.artifact.state, 'merged');
  assert.equal(fs.readFileSync(path.join(repo, 'feature.txt'), 'utf8'), 'hello from Nadia');
  assert.equal(await isClean(repo), true);
  const [decision] = searchDecisions(db, { roomId: room.id });
  assert.equal(decision!.memberTally.approve, 2);
  assert.deepEqual(decision!.votes.map(v => v.voter).sort(), ['Ada', 'Rex']);
  assert.ok(decision!.votes.every(v => v.model !== ''), 'the record says which model voted');
  assert.match(decision!.poll.outcome!, /merged/);
});

test('a rejected proposal is reworked in its worktree and merged on the re-vote', async () => {
  // The fake proposer appends a line on its rework turn; the fake reviewers
  // reject once, then approve.
  assert.equal(res.artifact.state, 'merged');
  assert.equal(res.polls.length, 2);
  assert.match(fs.readFileSync(path.join(repo, 'feature.txt'), 'utf8'), /addressed/);
  assert.equal(await currentBranch(repo), 'main', 'the integration branch never changed');
});

test('a proposal that conflicts with the integration tree ends with nothing half-merged', async () => {
  // main and the member branch both change the same line; the fake proposer
  // does not resolve it, so the cap is reached.
  assert.equal(res.artifact.state, 'escalated');
  assert.equal(await isClean(repo), true);
  assert.equal(await git(repo, ['rev-parse', 'HEAD']), headBefore);
});

test('three members propose at once in their own worktrees without trampling', async () => {
  // The point of the worktree model: parallel writing turns touch different
  // directories, so the only serialised step is the merge.
  const paths = (await Promise.all(members.map(m => ensureWorktree(db, { room, member: m }))))
    .map(w => w.path);
  assert.equal(new Set(paths).size, 3);
  await Promise.all(paths.map((p, i) => writeAndCommit(p, `f${i}.txt`, String(i))));
  for (const p of paths) assert.equal(await isClean(p), true);
});
```

- [ ] **Step 2: Run the whole suite and the typecheck**

Run: `node --test tests/ && npm run typecheck`
Expected: PASS, with plan 1's 105 tests still passing.

- [ ] **Step 3: Verify by hand against a real repository and a real CLI**

Not optional, and not replaceable by Step 1: the spec's bar is that this is a daily driver, and no test here has ever run a real agent CLI.

```bash
cd "$(mktemp -d)" && git clone <path-to-this-repo> q && cd q && npm install && npm test
npm start
```

Then, in the UI: import the agent that is authenticated on this machine (and a second one if two are), create a room pointed at a throwaway git repository with one commit, select the members, and type `/review HEAD`. Expected, and each is to be checked rather than assumed: the artifact appears with its state; each reviewer posts one message carrying a vote; the poll panel shows every vote with its reasoning and model; an approved artifact with a branch merges and the file is in the project folder; a rejected one produces a rework turn whose diff lands in that member's worktree under `.quorum/worktrees/`, followed by a second poll without anyone asking; `git status` in the project folder is clean and shows no untracked `.quorum`; and the decision record holds the whole thing and is searchable. Record what the room cost in turns.

- [ ] **Step 4: Update the README**

Add: `git` to the prerequisites; a *Proposing and reviewing a change* walkthrough covering `/review <ref>`, a member proposing its branch, the vote, the merge and the rework cycle; a *Worktrees* section saying where they live, that the project folder is the shared integration tree, that `.quorum/` is excluded through `.git/info/exclude` rather than the user's `.gitignore`, and how a branch is treated after a merge or an abandonment; a *Decision record* section; and the defaults for re-vote cycles and the diff cap. Move worktrees, artifacts, polls and the decision record out of "what it does not do yet" and replace that section with what is still genuinely absent: watching the repo and opening reviews automatically, polls binding outside the room, and any multi-human use.

State plainly that a review costs one turn per reviewer per cycle plus one rework turn, so a three-member room's rejected-then-approved review is seven turns — the number the human is budgeting in.

- [ ] **Step 5: Commit**

```bash
git add tests/review.integration.test.ts README.md
git commit -m "test: the whole loop against real git, and a readme to match"
```

---

## Self-Review

**Spec coverage.** Every part of the design that plan 1 left out maps to a task. Members write, each in its own worktree → Tasks 1, 2, 5, 6. Artifacts and what starts a review → Tasks 3, 7 (`/review <ref>`, a member's branch, a pasted diff). Rounds on top of free-form chat, with the vote folded into the final turn → Task 7. Polls and what binding enforces → Tasks 3, 4, 7, 8. Rework then automatic re-vote with a capped number of cycles → Task 7. The human votes and can override, stored as a separate field → Tasks 4, 7, 10. The decision record, searchable, naming each member's model → Tasks 4, 9, 10. Budgets and concurrency → Task 7 (the round budget bounds a review; fan-out is reused). Worktree lifecycle, the one thing the spec explicitly hands to the builder → Task 2, decided and tested: created on demand, kept across renames, reset to the integration head after a merge, removed with its branch on abandonment. Two plan-1 deferrals → Task 6 (`reply_to` validation), Task 9 and Task 10 (room membership and threading). Nothing in the spec is left without a task; the one thing still deliberately unbuilt is the rolling summary, which plan 1 left as a parameter and the spec leaves to the builder — rooms keep passing `null`, and a review's artifact is what carries the context instead.

**Step scan.** Every step is a test with assertions, an implementation step naming a signature and the values the spec pins, a command with its expected output, or a commit. The only full copy specified is what another module parses or a human reads: `REVIEW_INSTRUCTION`'s "this is your one turn" clause (Task 7 depends on the vote arriving in that turn), `VOTE_REPROMPT` (Task 6's retry), and the `LEGAL` transition table (the state machine *is* that table, so it is data, not a body).

**Type consistency.** `Artifact`/`ArtifactState` from Task 3 are used unchanged in 7, 9, 10. `Poll`, `Vote`, `Decision` and `normaliseChoice` from Task 4 are used in 6, 7, 9, 10. `GitFn` threads from Task 1 through 2 and 7 the way plan 1's `SpawnFn` threads through `turn` and `router`. `Worktree.branch` is the single name for a member's branch everywhere, including `Artifact.branch`. `turnsToday` has exactly one home after Task 7 — `src/budget.ts` — and `src/router.ts` is changed in the same task to import it from there. `RunArgs.write` is optional in Task 5 precisely so plan 1's adapter tests still compile.

**Review Focus.** All five have a test in the task that owns the code: a non-repo or empty-repo project folder (Task 2, unit and integration); a merge that conflicts or a dirty integration tree (Task 7, and again against real git in Task 11); illegal and colliding friendly names (Task 2); a missing or unreadable vote, and the rule that a tie or an all-abstain poll never merges (Tasks 4, 6, 7); an out-of-room or invented `replyTo` (Task 6).

**Proportion.** ~1,120 lines against a 385-line spec — 2.9x, the same ratio as plan 1 and for the same reason: 11 tasks times the task template, with the tests carrying the specification of each task. No step contains a function body. If it reads long during execution, the tests are the part to keep.
