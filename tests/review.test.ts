import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from '../src/db.ts';
import { importAgent } from '../src/registry.ts';
import { createRoom, roomMembers } from '../src/rooms.ts';
import type { Member, Room } from '../src/rooms.ts';
import { DEFAULT_LIMITS } from '../src/budget.ts';
import { blockedMembers, getArtifact, transition } from '../src/artifacts.ts';
import { APPROVE, REJECT, searchDecisions, tally } from '../src/polls.ts';
import { ZERO_USAGE } from '../src/engines/types.ts';
import type { EngineAdapter, RunArgs } from '../src/engines/types.ts';
import type { SpawnFn } from '../src/turn.ts';
import { ensureWorktree, getWorktree } from '../src/worktrees.ts';
import type { GitFn, GitResult } from '../src/git.ts';
import {
  REVIEW_INSTRUCTION, handleCommand, humanDecision, parseCommand, proposeArtifact, runReview,
} from '../src/review.ts';

const DIFF = 'diff --git a/x.ts b/x.ts\n+const x = 1;\n';
const ok = (stdout = ''): GitResult => ({ stdout, stderr: '', code: 0 });

type GitRecorder = GitFn & { calls: string[][] };

/**
 * A git that answers everything a review asks, with the two failure modes
 * the review has to handle switchable.
 */
function fakeGit(options: {
  dirty?: boolean;
  conflict?: boolean;
  mergeError?: string;
  diff?: string;
  slowMerge?: boolean;
  /** The rework turn wrote nothing into its worktree. */
  reworkWroteNothing?: boolean;
} = {}): GitRecorder {
  const calls: string[][] = [];
  const run = (async (cwd: string, args: string[]) => {
    calls.push(args);
    const [cmd] = args;
    if (cmd === 'rev-parse' && args.includes('--git-path')) return ok('.git/info/exclude');
    if (cmd === 'rev-parse' && args.includes('--abbrev-ref')) return ok('main\n');
    if (cmd === 'rev-parse') return ok('true\n');
    // A member's worktree is dirty after its rework turn wrote files there;
    // the project folder is clean unless the test says otherwise.
    if (cmd === 'status') {
      const inWorktree = cwd.includes('/.quorum/worktrees/');
      if (inWorktree) return ok(options.reworkWroteNothing ? '' : ' M sum.ts\n');
      return ok(options.dirty ? ' M a.txt\n' : '');
    }
    if (cmd === 'diff' || cmd === 'show') return ok(options.diff ?? DIFF);
    if (cmd === 'worktree' && args[1] === 'add') {
      fs.mkdirSync(args[4]!, { recursive: true });
      return ok();
    }
    if (cmd === 'merge' && args[1] === '--no-ff') {
      if (options.slowMerge) await new Promise(resolve => setTimeout(resolve, 20));
      if (options.mergeError) return { stdout: '', stderr: options.mergeError, code: 128 };
      return options.conflict
        ? { stdout: '', stderr: 'CONFLICT (content): Merge conflict in a.txt', code: 1 }
        : ok('Merge made.');
    }
    return ok();
  }) as GitRecorder;
  run.calls = calls;
  return run;
}

/** An adapter that records the RunArgs it was given and passes stdout through. */
function testEngine(seen: RunArgs[]): EngineAdapter {
  return {
    id: 'codex',
    argv(args: RunArgs) { seen.push(args); return ['exec']; },
    parse: (stdout: string) => ({ text: stdout, usage: ZERO_USAGE }),
  };
}

function block(vote: string | null): string {
  return `\n\n\`\`\`json\n{"mentions":[],"replyTo":null,"vote":${JSON.stringify(vote)}}\n\`\`\``;
}

/**
 * A spawn that answers as whichever member the prompt addresses, taking the
 * next scripted reply for that member each time it is called.
 */
function scriptedSpawn(
  script: Record<string, (string | null)[]>,
  prose: Record<string, string> = {},
  failing: string[] = [],
) {
  const queues: Record<string, (string | null)[]> = {};
  for (const [name, votes] of Object.entries(script)) queues[name] = [...votes];
  const calls: { name: string; stdin: string; cwd: string }[] = [];

  const fn: SpawnFn = async (_cmd, _argv, stdin, options) => {
    const match = /You are @(.+?) in this room\./.exec(stdin);
    const name = match ? match[1]! : 'unknown';
    calls.push({ name, stdin, cwd: options.cwd });
    if (failing.includes(name)) {
      return {
        stdout: '', stderr: `The '${name}' model is not supported with this account.`,
        code: 1, timedOut: false, startError: null,
      };
    }
    const queue = queues[name] ?? [];
    const vote = queue.length > 1 ? queue.shift()! : (queue[0] ?? null);
    const text = `${prose[name] ?? 'Seems fine to me.'}${block(vote)}`;
    return { stdout: text, stderr: '', code: 0, timedOut: false, startError: null };
  };
  return { fn, calls };
}

function projectDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-review-'));
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  return dir;
}

function fixture(names = ['Nadia', 'Ada', 'Rex']): {
  db: DatabaseSync; room: Room; members: Member[]; proposer: Member;
} {
  const db = openDb(':memory:');
  migrate(db);
  const ids = names.map((name, i) =>
    importAgent(db, { engine: 'codex', model: `model-${i}`, name }).id);
  const room = createRoom(db, { name: 'r', projectPath: projectDir(), memberIds: ids });
  const members = roomMembers(db, room.id);
  return { db, room, members, proposer: members[0]! };
}

type DepsBundle = {
  deps: any;
  git: GitRecorder;
  spawn: ReturnType<typeof scriptedSpawn>;
  seen: RunArgs[];
};

function deps(
  script: Record<string, (string | null)[]>,
  gitOptions: Parameters<typeof fakeGit>[0] = {},
  prose: Record<string, string> = {},
  extra: Record<string, unknown> = {},
  failing: string[] = [],
): DepsBundle {
  const git = fakeGit(gitOptions);
  const spawn = scriptedSpawn(script, prose, failing);
  const seen: RunArgs[] = [];
  return {
    git, spawn, seen,
    deps: { engines: { codex: testEngine(seen) }, spawn: spawn.fn, git, ...extra },
  };
}

/** A proposed artifact on the proposer's branch, ready to review. */
async function proposed(f: ReturnType<typeof fixture>, bundle: DepsBundle) {
  await ensureWorktree(f.db, { room: f.room, member: f.proposer, git: bundle.git });
  return proposeArtifact(f.db, {
    roomId: f.room.id, title: 'cap the diff',
    proposerAgentId: f.proposer.agentId, git: bundle.git,
  });
}

test('a review runs one turn per reviewer, excluding the proposer, and folds in the vote', async () => {
  const f = fixture();
  const b = deps({ Ada: [APPROVE], Rex: [APPROVE] });
  const artifact = await proposed(f, b);
  const res = await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });

  assert.deepEqual(res.turns.map(t => t.message!.author).sort(), ['Ada', 'Rex']);
  assert.equal(res.polls.length, 1);
  assert.deepEqual(tally(f.db, res.polls[0]!.id), { approve: 2 });
  assert.ok(b.spawn.calls.every(c => c.stdin.includes(REVIEW_INSTRUCTION)));
  assert.ok(b.spawn.calls.every(c => c.stdin.includes(DIFF.trim())), 'the diff travels');
  assert.ok(b.seen.every(a => a.write !== true), 'reviewers run read-only');
  assert.ok(b.seen.every(a => a.cwd === f.room.projectPath), 'reviewers run in the project folder');
});

test('an approved artifact merges into the integration tree and the poll closes merged', async () => {
  const f = fixture();
  const b = deps({ Ada: [APPROVE], Rex: [APPROVE] });
  const artifact = await proposed(f, b);
  const res = await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });

  assert.equal(res.artifact.state, 'merged');
  assert.match(res.polls[0]!.outcome!, /merged/);
  const merge = b.git.calls.find(args => args[0] === 'merge' && args[1] === '--no-ff');
  assert.ok(merge, 'the merge ran');
  assert.equal(merge!.at(-1), 'quorum/nadia');
  assert.ok(b.git.calls.some(args => args[0] === 'reset'), 'the branch was moved up');
});

// Review Focus 2
test('a merge conflict sends the artifact back as rework with the conflict as the objection', async () => {
  const f = fixture();
  const b = deps({ Ada: [APPROVE], Rex: [APPROVE], Nadia: [null] }, { conflict: true });
  const artifact = await proposed(f, b);
  await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });

  const rework = b.spawn.calls.find(c => c.name === 'Nadia');
  assert.ok(rework, 'the proposer got a rework turn');
  assert.match(rework!.stdin, /Merge conflict in a\.txt/);
  assert.ok(b.git.calls.some(args => args.join(' ') === 'merge --abort'));
});

// Review Focus 2
test('a dirty integration tree refuses the merge and escalates rather than forcing it', async () => {
  const f = fixture();
  const b = deps({ Ada: [APPROVE], Rex: [APPROVE] }, { dirty: true });
  const artifact = await proposed(f, b);
  const res = await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });

  assert.equal(res.artifact.state, 'escalated');
  assert.ok(res.notices.some(n => /uncommitted changes/.test(n)));
  assert.ok(!b.git.calls.some(args => args[0] === 'merge'), 'nothing was merged');
  assert.match(res.polls[0]!.outcome!, /uncommitted/);
});

// Found by running the real thing against a repository with no git identity.
test('a merge that could not run at all escalates instead of inventing an objection', async () => {
  const f = fixture();
  const b = deps({ Ada: [APPROVE], Rex: [APPROVE], Nadia: [null] },
    { mergeError: 'fatal: unable to auto-detect email address' });
  const artifact = await proposed(f, b);
  const res = await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });

  assert.equal(res.artifact.state, 'escalated');
  assert.equal(b.spawn.calls.filter(c => c.name === 'Nadia').length, 0,
    'no rework turn: there is nothing for the proposer to fix');
  assert.ok(res.notices.some(n => /auto-detect email address/.test(n)),
    'the git error reaches the human verbatim');
  assert.match(res.polls[0]!.outcome!, /could not be merged|not merged/);
});

// C2: the same failure mode the merge path already handles, one step earlier.
test('reviewer turns that all fail are an environment failure, not a rejection', async () => {
  const f = fixture();
  const b = deps({ Nadia: [null] }, {}, {}, {}, ['Ada', 'Rex']);
  const artifact = await proposed(f, b);
  const res = await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });

  assert.equal(res.artifact.state, 'escalated');
  assert.equal(res.polls.length, 1, 'no re-vote: nobody rejected anything');
  assert.equal(b.spawn.calls.filter(c => c.name === 'Nadia').length, 0,
    'no rework turn: there is nothing for the proposer to address');
  assert.ok(res.notices.some(n => /not supported with this account/.test(n)),
    'the human is told what actually went wrong');
  assert.match(res.polls[0]!.outcome!, /could not|no vote/i);
});

test('a single reviewer failing is still a real vote from the rest', async () => {
  const f = fixture();
  const b = deps({ Ada: [APPROVE], Nadia: [null] }, {}, {}, {}, ['Rex']);
  const artifact = await proposed(f, b);
  const res = await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });
  assert.equal(res.artifact.state, 'merged');
  assert.deepEqual(tally(f.db, res.polls[0]!.id), { approve: 1, abstain: 1 });
});

// I1: escalated is the normal end state for everything that needs the human,
// so it has to be possible to look again once they have fixed the cause.
test('an escalated artifact can be reviewed again', async () => {
  const f = fixture();
  const b = deps({ Ada: [APPROVE], Rex: [APPROVE] }, { dirty: true });
  const artifact = await proposed(f, b);
  const first = await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });
  assert.equal(first.artifact.state, 'escalated');

  // The human commits their work; the room looks again.
  const clean = deps({ Ada: [APPROVE], Rex: [APPROVE] });
  const second = await runReview(f.db, {
    roomId: f.room.id, artifactId: artifact.id, deps: clean.deps,
  });
  assert.equal(second.artifact.state, 'merged');
});

// I6: the spec says the room refuses to route other turns to a blocked
// member. Reviewing someone else's change is another turn.
test('a member that owes the room a rework is not asked to review', async () => {
  const f = fixture();
  const b = deps({ Ada: [REJECT], Rex: [REJECT], Nadia: [null] }, {}, {}, { maxCycles: 0 });
  const first = await proposed(f, b);
  const rejected = await runReview(f.db, { roomId: f.room.id, artifactId: first.id, deps: b.deps });
  assert.equal(rejected.artifact.state, 'escalated');
  transition(f.db, first.id, 'rejected');

  const second = deps({ Ada: [APPROVE], Rex: [APPROVE], Nadia: [APPROVE] });
  const other = await proposeArtifact(f.db, {
    roomId: f.room.id, title: 'someone else change', diff: 'diff --git a/z b/z\n+z\n',
    git: second.git,
  });
  const res = await runReview(f.db, { roomId: f.room.id, artifactId: other.id, deps: second.deps });
  assert.ok(!second.spawn.calls.some(c => c.name === 'Nadia'),
    'a blocked member took a review turn');
  assert.ok(res.notices.some(n => /Nadia/.test(n) && /rework/.test(n)));
});

// I5: a failure while setting up the rework must not leave the proposer
// blocked forever with nothing said in the room.
test('a rework that cannot even start escalates instead of muting the proposer', async () => {
  const f = fixture();
  const b = deps({ Ada: [REJECT], Rex: [REJECT], Nadia: [null] });
  const artifact = await proposed(f, b);
  // The project folder stops being a repository between proposal and review,
  // and the member's checkout is gone with it — so ensureWorktree has to
  // make a new one, and cannot.
  fs.rmSync(getWorktree(f.db, f.room.id, f.proposer.agentId)!.path,
    { recursive: true, force: true });
  b.deps.git = async (_cwd: string, args: string[]) =>
    args[0] === 'rev-parse' && !args.includes('--abbrev-ref') && !args.includes('--git-path')
      ? { stdout: '', stderr: 'fatal: not a git repository', code: 128 }
      : { stdout: '', stderr: '', code: 0 };

  const res = await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });
  assert.equal(res.artifact.state, 'escalated', 'not left stuck in rejected');
  assert.deepEqual(blockedMembers(f.db, f.room.id), [], 'the proposer is not muted');
  assert.ok(res.notices.some(n => /not a git repository/.test(n)));
});

// I8, found by probing the real Codex CLI: a workspace-write sandbox rooted
// at the worktree cannot write <project>/.git/worktrees/<name>/index.lock, so
// the member physically cannot commit. Quorum commits for it.
test('a rework that changed nothing escalates rather than re-running the same vote', async () => {
  const f = fixture();
  const b = deps({ Ada: [REJECT], Rex: [REJECT], Nadia: [null] }, { reworkWroteNothing: true });
  const artifact = await proposed(f, b);
  const res = await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });
  assert.equal(res.artifact.state, 'escalated');
  assert.equal(res.polls.length, 1, 'no second vote on an unchanged change');
  assert.ok(res.notices.some(n => /changed no files/.test(n)));
});

test('Quorum commits the rework itself, so the member needs no git at all', async () => {
  const f = fixture();
  const b = deps(
    { Ada: [REJECT, APPROVE], Rex: [REJECT, APPROVE], Nadia: [null] },
    {}, { Ada: 'the empty case', Rex: 'the empty case' },
  );
  const artifact = await proposed(f, b);
  await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });

  const worktreePath = b.spawn.calls.find(c => c.name === 'Nadia')!.cwd;
  const commits = b.git.calls.filter(args => args[0] === 'commit');
  assert.equal(commits.length, 1, 'exactly one commit per rework turn');
  assert.ok(b.git.calls.some(args => args[0] === 'add' && args[1] === '-A'));
  assert.ok(worktreePath.endsWith('/nadia'));
});

test('a rejection reworks the proposer in its own worktree and re-votes by itself', async () => {
  const f = fixture();
  const b = deps(
    { Ada: [REJECT, APPROVE], Rex: [REJECT, APPROVE], Nadia: [null] },
    {},
    { Ada: 'the diff ignores the empty case', Rex: 'same, the empty case' },
  );
  const artifact = await proposed(f, b);
  const res = await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });

  assert.equal(res.polls.length, 2, 'the re-vote ran without being asked for');
  assert.equal(res.artifact.state, 'merged');
  const rework = b.spawn.calls.find(c => c.name === 'Nadia')!;
  assert.match(rework.cwd, /\.quorum\/worktrees\/nadia$/);
  assert.match(rework.stdin, /the diff ignores the empty case/, 'the objection travels');
  const writeTurn = b.seen.find(a => a.write === true);
  assert.ok(writeTurn, 'the rework turn may write');
  assert.equal(writeTurn!.cwd, rework.cwd);
  assert.equal(getArtifact(f.db, artifact.id)!.cycles, 1);
});

test('the re-vote cycle cap stops the loop and escalates to the human', async () => {
  const f = fixture();
  const b = deps({ Ada: [REJECT], Rex: [REJECT], Nadia: [null] }, {}, {}, { maxCycles: 2 });
  const artifact = await proposed(f, b);
  const res = await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });

  assert.equal(res.polls.length, 3, 'the first vote plus two re-votes');
  assert.equal(res.artifact.state, 'escalated');
  assert.ok(res.notices.some(n => /escalat/i.test(n)));
});

// Review Focus 4
test('an all-abstain review does not merge, and each abstention is surfaced', async () => {
  const f = fixture();
  const b = deps({ Ada: [null], Rex: [null], Nadia: [null] });
  const artifact = await proposed(f, b);
  const res = await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });

  assert.notEqual(res.artifact.state, 'merged');
  assert.deepEqual(tally(f.db, res.polls[0]!.id), { abstain: 2 });
  assert.ok(res.notices.some(n => /abstain/i.test(n)));
  assert.ok(!b.git.calls.some(args => args[0] === 'merge'));
});

test('a room with no reviewers escalates instead of approving itself', async () => {
  const f = fixture(['Nadia']);
  const b = deps({});
  const artifact = await proposed(f, b);
  const res = await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });

  assert.equal(res.artifact.state, 'escalated');
  assert.ok(res.notices.some(n => /no other member/.test(n)));
  assert.equal(b.spawn.calls.length, 0, 'no turns were spent');
});

test('the round budget bounds a review, and a refusal escalates with its reason', async () => {
  const f = fixture();
  const b = deps({ Ada: [APPROVE], Rex: [APPROVE] }, {}, {},
    { limits: { ...DEFAULT_LIMITS, maxRoundTurns: 1 } });
  const artifact = await proposed(f, b);
  const res = await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });

  // Nothing is spent: the budget refuses before the batch runs, and a review
  // that cannot run every reviewer is escalated rather than tallied, so a
  // turn taken here would be paid for and then thrown away.
  assert.equal(res.turns.length, 0);
  assert.equal(b.spawn.calls.length, 0);
  assert.equal(res.artifact.state, 'escalated');
  assert.ok(res.notices.some(n => /round turn budget/.test(n)));
  assert.ok(res.notices.some(n => /yours to decide/.test(n)));
});

test('two reviews merging at once do not interleave their git commands', async () => {
  const f = fixture();
  const b = deps({ Ada: [APPROVE], Rex: [APPROVE] }, { slowMerge: true });
  const first = await proposed(f, b);
  const second = await proposeArtifact(f.db, {
    roomId: f.room.id, title: 'second change', diff: 'diff --git a/y b/y\n+y\n',
    proposerAgentId: f.proposer.agentId, branch: 'quorum/nadia', git: b.git,
  });

  await Promise.all([
    runReview(f.db, { roomId: f.room.id, artifactId: first.id, deps: b.deps }),
    runReview(f.db, { roomId: f.room.id, artifactId: second.id, deps: b.deps }),
  ]);

  // The critical section is "is the tree clean?" then "merge". Interleaved,
  // the sequence would be status,status,merge,merge: both reviews would have
  // judged the tree before either changed it.
  const critical = b.git.calls
    .filter(args => args[0] === 'status' || (args[0] === 'merge' && args[1] === '--no-ff'))
    .map(args => args[0]);
  assert.deepEqual(critical, ['status', 'merge', 'status', 'merge']);
});

test('the human override merges a rejected artifact and is recorded as the human decision', async () => {
  const f = fixture();
  const b = deps({ Ada: [REJECT], Rex: [REJECT], Nadia: [null] }, {}, {}, { maxCycles: 0 });
  const artifact = await proposed(f, b);
  const rejected = await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });
  assert.equal(rejected.artifact.state, 'escalated');

  const res = await humanDecision(f.db, {
    pollId: rejected.polls[0]!.id, choice: APPROVE, reason: 'ships today', deps: b.deps,
  });
  assert.equal(res.artifact.state, 'merged');

  const [decision] = searchDecisions(f.db, { roomId: f.room.id });
  assert.equal(decision!.poll.humanChoice, APPROVE);
  assert.equal(decision!.poll.humanReason, 'ships today');
  assert.equal(decision!.memberTally.reject, 2, 'the tally still shows the room rejected it');
});

test('the human can also reject what the room approved, which sends it to rework', async () => {
  const f = fixture();
  const b = deps({ Ada: [APPROVE], Rex: [APPROVE], Nadia: [null] });
  const artifact = await proposed(f, b);
  const approved = await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });
  assert.equal(approved.artifact.state, 'merged');

  const second = await proposeArtifact(f.db, {
    roomId: f.room.id, title: 'another', diff: 'diff --git a/z b/z\n+z\n',
    proposerAgentId: f.proposer.agentId, branch: 'quorum/nadia', git: b.git,
  });
  const voted = await runReview(f.db, { roomId: f.room.id, artifactId: second.id, deps: b.deps });
  await assert.rejects(
    () => humanDecision(f.db, { pollId: voted.polls[0]!.id, choice: REJECT, deps: b.deps }),
    /already closed|merged/,
    'a decision already acted on cannot be quietly reversed',
  );
});

test('/review <ref> posts the human message, builds the artifact and runs the round', async () => {
  const f = fixture();
  const b = deps({ Ada: [APPROVE], Rex: [APPROVE] });
  assert.deepEqual(parseCommand('/review feature-x'), { name: 'review', arg: 'feature-x' });
  assert.deepEqual(parseCommand('  /review  feature-x  '), { name: 'review', arg: 'feature-x' });
  assert.equal(parseCommand('review this for me'), null);
  assert.equal(parseCommand('/other thing'), null);

  const res = await handleCommand(f.db, {
    roomId: f.room.id, author: 'dillan', text: '/review feature-x', deps: b.deps,
  });
  assert.equal(res.message.text, '/review feature-x');
  assert.equal(res.review!.artifact.gitRef, 'feature-x');
  assert.match(res.review!.artifact.diff, /^diff --git/m);
  // A /review artifact has no proposer, so every member reviews it.
  assert.equal(res.turns.length, 3);
});

test('/review with no ref tells the human what it needs instead of reviewing nothing', async () => {
  const f = fixture();
  const b = deps({});
  const res = await handleCommand(f.db, {
    roomId: f.room.id, author: 'dillan', text: '/review', deps: b.deps,
  });
  assert.equal(res.review, null);
  assert.ok(res.notices.some(n => /ref/.test(n)));
  assert.equal(b.spawn.calls.length, 0);
});

test('an artifact with no branch is approved but says plainly that nothing was merged', async () => {
  const f = fixture();
  const b = deps({ Ada: [APPROVE], Rex: [APPROVE] });
  const pasted = await proposeArtifact(f.db, {
    roomId: f.room.id, title: 'pasted diff', diff: DIFF, git: b.git,
  });
  const res = await runReview(f.db, { roomId: f.room.id, artifactId: pasted.id, deps: b.deps });

  assert.equal(res.artifact.state, 'approved');
  assert.match(res.polls[0]!.outcome!, /no branch to merge/);
  assert.ok(!b.git.calls.some(args => args[0] === 'merge'));
});

test('proposing nothing is refused before it costs a turn', async () => {
  const f = fixture();
  const b = deps({}, { diff: '' });
  await assert.rejects(
    () => proposeArtifact(f.db, { roomId: f.room.id, title: 'empty', ref: 'HEAD', git: b.git }),
    /nothing to review/);
  assert.equal(b.spawn.calls.length, 0);
});

test('a review emits artifact and poll events as it goes, not only at the end', async () => {
  const f = fixture();
  const events: string[] = [];
  const b = deps({ Ada: [APPROVE], Rex: [APPROVE] }, {}, {}, {
    onEvent: (_roomId: number, event: { type: string }) => events.push(event.type),
  });
  const artifact = await proposed(f, b);
  await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: b.deps });

  assert.ok(events.includes('artifact'));
  assert.ok(events.includes('poll'));
  assert.ok(events.includes('message'), 'each reply reaches the room as it lands');
});
