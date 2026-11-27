// The whole loop against real git: real worktrees, real branches, real merges.
//
// Every test in tests/review.test.ts injects a fake git, and plan 1 learned
// what that gap costs. Only the agent CLIs are faked here, and the fake does
// what a proposing member actually does: it writes a file inside the worktree
// it was given and commits it.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from '../src/db.ts';
import { importAgent } from '../src/registry.ts';
import { createRoom, roomMembers } from '../src/rooms.ts';
import type { Member, Room } from '../src/rooms.ts';
import { currentBranch, isClean } from '../src/git.ts';
import { APPROVE, REJECT, searchDecisions } from '../src/polls.ts';
import { ZERO_USAGE } from '../src/engines/types.ts';
import type { EngineAdapter, RunArgs } from '../src/engines/types.ts';
import type { SpawnFn } from '../src/turn.ts';
import { ensureWorktree } from '../src/worktrees.ts';
import { proposeArtifact, runReview } from '../src/review.ts';
import { commitAll, identityGit, remove, run, tempRepo, write } from './helpers/git-repo.ts';

/** Commit inside a worktree the way a member would. */
function writeAndCommit(dir: string, file: string, body: string): Promise<void> {
  write(dir, file, body);
  return commitAll(dir, `quorum test: ${file}`);
}

function roomOver(projectPath: string, names: string[]): {
  db: DatabaseSync; room: Room; members: Member[]; proposer: Member;
} {
  const db = openDb(':memory:');
  migrate(db);
  const ids = names.map((name, i) =>
    importAgent(db, { engine: 'codex', model: `model-${i}`, name }).id);
  const room = createRoom(db, { name: 'r', projectPath, memberIds: ids });
  const members = roomMembers(db, room.id);
  return { db, room, members, proposer: members[0]! };
}

const passthroughEngine: EngineAdapter = {
  id: 'codex',
  argv: (_args: RunArgs) => ['exec'],
  parse: (stdout: string) => ({ text: stdout, usage: ZERO_USAGE }),
};

function block(vote: string | null): string {
  return `\n\n\`\`\`json\n{"mentions":[],"replyTo":null,"vote":${JSON.stringify(vote)}}\n\`\`\``;
}

/**
 * Agent CLIs, faked.
 *
 * A reviewer answers with its scripted vote. The proposer, on a write turn,
 * does what a real one does: it changes files in the directory it was given
 * and stops there. It does not commit — a real Codex member cannot (its
 * sandbox cannot write the worktree's index.lock) and a real Claude member
 * is given no shell — so Quorum commits the worktree afterwards.
 */
function agents(input: {
  votes: Record<string, (string | null)[]>;
  onRework?: (cwd: string) => void | Promise<void>;
  reasoning?: Record<string, string>;
}) {
  const queues: Record<string, (string | null)[]> = {};
  for (const [name, votes] of Object.entries(input.votes)) queues[name] = [...votes];
  const calls: { name: string; cwd: string; write: boolean; prompt: string }[] = [];

  const fn: SpawnFn = async (_cmd, _argv, stdin, options) => {
    const name = /You are @(.+?) in this room\./.exec(stdin)?.[1] ?? 'unknown';
    const isRework = stdin.includes('The room rejected your change');
    calls.push({ name, cwd: options.cwd, write: isRework, prompt: stdin });

    if (isRework) {
      await input.onRework?.(options.cwd);
      return {
        stdout: `I addressed the objections.${block(null)}`,
        stderr: '', code: 0, timedOut: false, startError: null,
      };
    }
    const queue = queues[name] ?? [];
    const vote = queue.length > 1 ? queue.shift()! : (queue[0] ?? null);
    const prose = input.reasoning?.[name] ?? 'Looks right to me.';
    return {
      stdout: `${prose}${block(vote)}`,
      stderr: '', code: 0, timedOut: false, startError: null,
    };
  };
  return { fn, calls };
}

function deps(spawn: SpawnFn, extra: Record<string, unknown> = {}) {
  return { engines: { codex: passthroughEngine }, spawn, git: identityGit, ...extra };
}

test('a member proposal is reviewed, approved and merged into the integration tree', async () => {
  const repo = await tempRepo();
  const f = roomOver(repo, ['Nadia', 'Ada', 'Rex']);
  const wt = await ensureWorktree(f.db, { room: f.room, member: f.proposer, git: identityGit });
  await writeAndCommit(wt.path, 'feature.txt', 'hello from Nadia\n');

  const cli = agents({ votes: { Ada: [APPROVE], Rex: [APPROVE] } });
  const artifact = await proposeArtifact(f.db, {
    roomId: f.room.id, title: 'add feature.txt',
    proposerAgentId: f.proposer.agentId, git: identityGit,
  });
  assert.match(artifact.diff, /feature\.txt/);

  const res = await runReview(f.db, {
    roomId: f.room.id, artifactId: artifact.id, deps: deps(cli.fn),
  });

  assert.equal(res.artifact.state, 'merged');
  assert.equal(fs.readFileSync(path.join(repo, 'feature.txt'), 'utf8'), 'hello from Nadia\n');
  assert.equal(await isClean(repo), true);
  assert.equal(await currentBranch(repo), 'main', 'the integration branch never changed');

  const [decision] = searchDecisions(f.db, { roomId: f.room.id });
  assert.equal(decision!.memberTally.approve, 2);
  assert.deepEqual(decision!.votes.map(v => v.voter).sort(), ['Ada', 'Rex']);
  assert.ok(decision!.votes.every(v => v.model !== ''), 'the record says which model voted');
  assert.match(decision!.poll.outcome!, /merged/);
  remove(repo);
});

test('a rejected proposal is reworked in its worktree and merged on the re-vote', async () => {
  const repo = await tempRepo();
  const f = roomOver(repo, ['Nadia', 'Ada', 'Rex']);
  const wt = await ensureWorktree(f.db, { room: f.room, member: f.proposer, git: identityGit });
  await writeAndCommit(wt.path, 'feature.txt', 'first attempt\n');

  const cli = agents({
    votes: { Ada: [REJECT, APPROVE], Rex: [REJECT, APPROVE] },
    reasoning: { Ada: 'it ignores the empty case', Rex: 'same, the empty case' },
    onRework: cwd => {
      assert.equal(cwd, wt.path, 'the rework turn ran in the proposer own worktree');
      // Writes only: committing is Quorum's job now.
      write(cwd, 'feature.txt', 'first attempt, addressed\n');
    },
  });

  const artifact = await proposeArtifact(f.db, {
    roomId: f.room.id, title: 'add feature.txt',
    proposerAgentId: f.proposer.agentId, git: identityGit,
  });
  const res = await runReview(f.db, {
    roomId: f.room.id, artifactId: artifact.id, deps: deps(cli.fn),
  });

  assert.equal(res.polls.length, 2, 'the re-vote ran without being asked for');
  assert.equal(res.artifact.state, 'merged');
  assert.match(fs.readFileSync(path.join(repo, 'feature.txt'), 'utf8'), /addressed/);
  assert.match(await run(repo, ['log', '--oneline']), /quorum: rework of/,
    'Quorum committed the member work for it');

  // The re-vote has to be about what the rework committed. Voting again on
  // the diff the room already rejected asks the room the same question twice.
  const reviewPrompts = cli.calls.filter(c => !c.write).map(c => c.prompt);
  assert.equal(reviewPrompts.length, 4, 'two reviewers, twice');
  assert.ok(!reviewPrompts[0]!.includes('addressed'), 'the first round saw the first attempt');
  assert.ok(reviewPrompts.slice(2).every(p => p.includes('addressed')),
    'the re-vote saw the reworked diff');
  assert.match(res.artifact.diff, /addressed/);
  assert.equal(await currentBranch(repo), 'main', 'the integration branch never changed');
  assert.equal(await isClean(repo), true);

  const decisions = searchDecisions(f.db, { roomId: f.room.id });
  assert.equal(decisions.length, 2);
  assert.ok(decisions.some(d => /rejected/.test(d.poll.outcome!)));
  assert.ok(decisions.some(d => /merged/.test(d.poll.outcome!)));
  remove(repo);
});

test('a proposal that conflicts with the integration tree ends with nothing half-merged', async () => {
  const repo = await tempRepo();
  const f = roomOver(repo, ['Nadia', 'Ada', 'Rex']);
  const wt = await ensureWorktree(f.db, { room: f.room, member: f.proposer, git: identityGit });
  await writeAndCommit(wt.path, 'a.txt', 'the member version\n');
  // The integration branch moves underneath it, touching the same line.
  write(repo, 'a.txt', 'the human version\n');
  await commitAll(repo, 'the human got there first');
  const headBefore = await run(repo, ['rev-parse', 'HEAD']);

  // The proposer does not resolve anything on its rework turn, so there is
  // nothing new to vote on and the artifact ends up with the human.
  const cli = agents({ votes: { Ada: [APPROVE], Rex: [APPROVE] }, onRework: () => {} });
  const artifact = await proposeArtifact(f.db, {
    roomId: f.room.id, title: 'change a.txt',
    proposerAgentId: f.proposer.agentId, git: identityGit,
  });
  const res = await runReview(f.db, {
    roomId: f.room.id, artifactId: artifact.id, deps: deps(cli.fn, { maxCycles: 1 }),
  });

  assert.equal(res.artifact.state, 'escalated');
  assert.equal(await isClean(repo), true, 'no merge left in progress');
  assert.equal(await run(repo, ['rev-parse', 'HEAD']), headBefore, 'nothing was merged');
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'the human version\n');
  assert.ok(res.notices.some(n => /yours to decide/.test(n)));
  assert.ok(res.notices.some(n => /conflict/i.test(n) || /changed no files/.test(n)));
  remove(repo);
});

test('three members propose at once in their own worktrees without trampling', async () => {
  const repo = await tempRepo();
  const f = roomOver(repo, ['Nadia', 'Ada', 'Rex']);
  const trees = [];
  for (const member of f.members) {
    trees.push(await ensureWorktree(f.db, { room: f.room, member, git: identityGit }));
  }
  assert.equal(new Set(trees.map(t => t.path)).size, 3);

  // The point of the worktree model: parallel writing turns touch different
  // directories, so the only serialised step is the merge.
  await Promise.all(trees.map((t, i) => writeAndCommit(t.path, `f${i}.txt`, String(i))));
  for (const [i, t] of trees.entries()) {
    assert.equal(await isClean(t.path), true);
    assert.equal(await currentBranch(t.path), t.branch);
    assert.equal(fs.existsSync(path.join(t.path, `f${(i + 1) % 3}.txt`)), false);
  }
  assert.equal(await isClean(repo), true);
  assert.equal(fs.existsSync(path.join(repo, 'f0.txt')), false, 'nothing lands without a vote');
  remove(repo);
});

test('the human own repository is left exactly as it was found', async () => {
  const repo = await tempRepo();
  const f = roomOver(repo, ['Nadia', 'Ada']);
  const before = execFileSync('git', ['-C', repo, 'status', '--porcelain', '--untracked-files=all'],
    { encoding: 'utf8' });
  const wt = await ensureWorktree(f.db, { room: f.room, member: f.proposer, git: identityGit });
  await writeAndCommit(wt.path, 'feature.txt', 'work\n');

  const cli = agents({ votes: { Ada: [APPROVE] } });
  const artifact = await proposeArtifact(f.db, {
    roomId: f.room.id, title: 'add feature.txt',
    proposerAgentId: f.proposer.agentId, git: identityGit,
  });
  await runReview(f.db, { roomId: f.room.id, artifactId: artifact.id, deps: deps(cli.fn) });

  const after = execFileSync('git', ['-C', repo, 'status', '--porcelain', '--untracked-files=all'],
    { encoding: 'utf8' });
  assert.equal(after, before, 'no untracked .quorum, nothing left staged or modified');
  remove(repo);
});
