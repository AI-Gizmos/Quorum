import type { DatabaseSync } from 'node:sqlite';
import type { Artifact } from './artifacts.ts';
import {
  blockedMembers, bumpCycle, createArtifact, getArtifact, transition,
} from './artifacts.ts';
import { DEFAULT_LIMITS, admitTurn, newRound, spend, turnsToday } from './budget.ts';
import type { Limits, Round } from './budget.ts';
import type { GitFn } from './git.ts';
import {
  commitWorktree, currentBranch, diffRef, isClean, mergeBranch, nodeGit,
} from './git.ts';
import type { Poll, Vote } from './polls.ts';
import {
  ABSTAIN, APPROVE, REJECT, castVote, closePoll, getPoll, memberOutcome, normaliseChoice,
  openPoll, pollVotes,
} from './polls.ts';
import type { Deps, RouteResult } from './router.ts';
import type { Member, Room } from './rooms.ts';
import { listRooms, roomMembers } from './rooms.ts';
import { appendMessage } from './transcript.ts';
import type { TurnOutcome } from './turn.ts';
import { runTurn } from './turn.ts';
import { ensureWorktree, getWorktree, refreshWorktree } from './worktrees.ts';

/**
 * Orchestrated review rounds.
 *
 * Free-form chat is the substrate; this is the shape laid over it when the
 * room has to decide something. The orchestrator exists for one reason: it
 * is the only thing that knows which turn is the last, which is what makes
 * the vote foldable into it. A separate poll phase would cost a full
 * preamble per voter, and ~80% of every turn is preamble.
 */

/** How many times a rejected change may be reworked before the human is asked. */
export const DEFAULT_MAX_CYCLES = 2;

/** How much of a reviewer's prose is kept as its reasoning in the record. */
const REASONING_CHARS = 300;

export type ReviewDeps = Deps & {
  git?: GitFn;
  maxCycles?: number;
};

export type ReviewResult = {
  artifact: Artifact;
  polls: Poll[];
  turns: TurnOutcome[];
  notices: string[];
};

export type CommandResult = RouteResult & { review: ReviewResult | null };

/**
 * What a reviewer is asked for.
 *
 * The last clause is load-bearing rather than stylistic: folding the vote
 * into the closing argument is what makes a review cost one turn per
 * reviewer instead of two.
 */
export const REVIEW_INSTRUCTION = [
  'Review the artifact above. Say concretely what is wrong with it and what you',
  'would change — not what is good about it.',
  '',
  'Then vote in this same reply: set "vote" in your json block to "approve" or',
  '"reject". A reject must name what to change, because the proposer is sent your',
  'words verbatim and nothing else.',
  '',
  'There is no separate vote later. This is your one turn.',
].join('\n');

/** What the proposer is asked for after a rejection. */
export function reworkInstruction(input: {
  objections: string[];
  branch: string;
  path: string;
}): string {
  const list = input.objections.length > 0
    ? input.objections.map((objection, i) => `${i + 1}. ${objection}`).join('\n')
    : '1. (no reasoning was recorded with the rejection)';
  return [
    'The room rejected your change. These are the objections, verbatim:',
    '',
    list,
    '',
    `Your worktree is ${input.path} and your branch is ${input.branch}.`,
    'Edit files only inside that directory and commit to that branch. Address every',
    'objection or say plainly why it is wrong. Then reply with what you changed.',
    '',
    'The room will vote again on what you commit, automatically.',
  ].join('\n');
}

/**
 * One merge at a time per room.
 *
 * Parallel writing turns are safe because they touch different worktrees;
 * integration is the one step that is not, so it is the one step that is
 * serialised. Checking the tree is clean and merging into it have to be
 * inside the same critical section, or two reviews both judge the tree
 * before either changes it.
 */
const mergeLocks = new Map<string, Promise<unknown>>();

/**
 * Keyed on the project folder, not the room: the thing being protected is
 * the integration tree, and two rooms can point at one repository.
 */
function withMergeLock<T>(projectPath: string, work: () => Promise<T>): Promise<T> {
  const previous = mergeLocks.get(projectPath) ?? Promise.resolve();
  const next = previous.then(work, work);
  mergeLocks.set(projectPath, next.catch(() => undefined));
  return next;
}

function requireRoom(db: DatabaseSync, roomId: number): Room {
  const room = listRooms(db).find(r => r.id === roomId);
  if (!room) throw new Error(`no room with id ${roomId}`);
  return room;
}

function requireArtifact(db: DatabaseSync, id: number): Artifact {
  const artifact = getArtifact(db, id);
  if (!artifact) throw new Error(`no artifact with id ${id}`);
  return artifact;
}

/** `/review <ref>` and nothing else, for now. */
export function parseCommand(text: string): { name: 'review'; arg: string } | null {
  const match = /^\s*\/review(?:\s+(.*))?$/.exec(text);
  if (!match) return null;
  return { name: 'review', arg: (match[1] ?? '').trim() };
}

/**
 * Build the artifact a review will be about.
 *
 * Three origins, as the spec allows: a git ref the human named, a member's
 * own branch after it has worked, or a diff pasted in by hand. Refuses an
 * empty diff — a review of nothing costs a turn per member and decides
 * nothing.
 */
export async function proposeArtifact(
  db: DatabaseSync,
  input: {
    roomId: number;
    title: string;
    ref?: string | null;
    diff?: string | null;
    branch?: string | null;
    proposerAgentId?: number | null;
    git?: GitFn;
  },
): Promise<Artifact> {
  const run = input.git ?? nodeGit;
  const room = requireRoom(db, input.roomId);

  let branch = input.branch ?? null;
  if (branch === null && input.proposerAgentId != null && !input.ref && !input.diff) {
    const worktree = getWorktree(db, room.id, input.proposerAgentId);
    if (!worktree) {
      throw new Error('that member has no worktree yet, so it has nothing to propose');
    }
    branch = worktree.branch;
  }

  const source = input.ref ?? branch;
  const diff = (input.diff ?? '').trim() !== ''
    ? input.diff!
    : source
      ? await diffRef(room.projectPath, source, run)
      : '';

  if (diff.trim() === '') {
    throw new Error(`nothing to review in ${source ?? 'the given diff'}`);
  }

  const artifact = createArtifact(db, {
    roomId: room.id,
    title: input.title,
    diff,
    proposerAgentId: input.proposerAgentId ?? null,
    gitRef: input.ref ?? null,
    branch,
  });
  return transition(db, artifact.id, 'proposed');
}

/** One review round's accumulating state, threaded through the helpers. */
type Session = {
  db: DatabaseSync;
  room: Room;
  deps: ReviewDeps;
  limits: Limits;
  fanOut: number;
  maxCycles: number;
  round: Round;
  reserved: number;
  polls: Poll[];
  turns: TurnOutcome[];
  notices: string[];
};

function notice(session: Session, text: string): void {
  session.notices.push(text);
  session.deps.onEvent?.(session.room.id, { type: 'notice', text });
}

function emitArtifact(session: Session, artifact: Artifact): Artifact {
  session.deps.onEvent?.(session.room.id, { type: 'artifact', artifact });
  return artifact;
}

function emitPoll(session: Session, poll: Poll): Poll {
  session.deps.onEvent?.(session.room.id, { type: 'poll', poll });
  return poll;
}

function move(session: Session, id: number, to: Artifact['state']): Artifact {
  return emitArtifact(session, transition(session.db, id, to));
}

/** Record a poll's close, keeping the room's copy of it current. */
function close(
  session: Session,
  poll: Poll,
  outcome: string,
  human?: { choice: string; reason?: string },
): Poll {
  const closed = closePoll(session.db, {
    pollId: poll.id,
    outcome,
    humanChoice: human?.choice ?? null,
    humanReason: human?.reason ?? null,
  });
  const index = session.polls.findIndex(p => p.id === closed.id);
  if (index === -1) session.polls.push(closed);
  else session.polls[index] = closed;
  return emitPoll(session, closed);
}

/**
 * Ask whether another turn may be taken, and say so when it may not.
 *
 * `reserved` counts turns this round has already committed to but whose
 * `turns` rows do not exist yet, so a round cannot overshoot the daily
 * ceiling by the width of its own fan-out.
 */
function admit(session: Session): { allow: boolean; reason?: string } {
  const verdict = admitTurn(
    session.round,
    turnsToday(session.db, session.room.id) + session.reserved,
    session.limits,
  );
  if (!verdict.allow) return { allow: false, reason: verdict.reason! };
  if (verdict.warn) {
    notice(session, `approaching the round turn budget `
      + `(${session.round.turns}/${session.limits.maxRoundTurns})`);
  }
  session.round = spend(session.round, 1);
  session.reserved++;
  return { allow: true };
}

/** The objections a rejection recorded, in the words the reviewers used. */
function objectionsFrom(votes: Vote[]): string[] {
  return votes
    .filter(vote => vote.choice === REJECT)
    .map(vote => `@${vote.voter}: ${vote.reasoning}`);
}

/**
 * Merge an approved change, or say why it was not merged.
 *
 * The clean check and the merge are one critical section: a dirty tree is
 * refused rather than merged into, because the human's own uncommitted work
 * would end up inside a merge commit attributed to a member.
 */
async function integrate(
  session: Session,
  artifact: Artifact,
  poll: Poll,
): Promise<{ merged: boolean; conflict: string | null; error: string | null }> {
  const run = session.deps.git ?? nodeGit;
  const { db, room } = session;

  return withMergeLock(room.projectPath, async () => {
    if (!await isClean(room.projectPath, run)) {
      return { merged: false, conflict: null, error: null };
    }
    const result = await mergeBranch(
      room.projectPath,
      { branch: artifact.branch!, message: `quorum: ${artifact.title}` },
      run,
    );
    if (result.merged) {
      const worktree = getWorktree(db, room.id, artifact.proposerAgentId ?? -1);
      if (worktree) await refreshWorktree(db, { room, worktree, git: run });
    }
    return result;
  });
}

/** Run the reviewers, cast their votes, and say what the room decided. */
async function collectVotes(
  session: Session,
  artifact: Artifact,
  poll: Poll,
  reviewers: Member[],
): Promise<{ complete: boolean; refusal: string | null; spoke: number; failures: string[] }> {
  const { db, room } = session;
  let spoke = 0;
  const failures: string[] = [];

  for (let i = 0; i < reviewers.length; i += session.fanOut) {
    const batch: Member[] = [];
    for (const member of reviewers.slice(i, i + session.fanOut)) {
      const verdict = admit(session);
      if (!verdict.allow) {
        return { complete: false, refusal: verdict.reason!, spoke, failures };
      }
      batch.push(member);
    }

    const outcomes = await Promise.all(batch.map(member => runTurn(db, {
      room,
      member,
      instruction: REVIEW_INSTRUCTION,
      artifact: artifact.diff,
      summary: null,
      engines: session.deps.engines,
      spawn: session.deps.spawn,
      voteOptions: poll.options,
    })));
    session.turns.push(...outcomes);

    for (const [index, outcome] of outcomes.entries()) {
      const member = batch[index]!;
      if (outcome.message) {
        session.deps.onEvent?.(room.id, { type: 'message', message: outcome.message });
      }
      session.deps.onEvent?.(room.id, {
        type: 'turn', status: outcome.status, author: member.name, reason: outcome.reason,
      });

      if (!outcome.message) {
        failures.push(`@${member.name}: ${outcome.reason ?? 'no reason given'}`);
        notice(session, `@${member.name} could not answer: `
          + `${outcome.reason ?? 'no reason given'}; recorded as abstain`);
      } else {
        spoke++;
      }
      const choice = normaliseChoice(outcome.data?.vote, poll.options);
      if (outcome.message && choice === null) {
        notice(session, `@${member.name} did not give a readable vote, recorded as abstain`);
      }
      castVote(db, {
        pollId: poll.id,
        agentId: member.agentId,
        voter: member.name,
        model: member.model,
        choice,
        reasoning: (outcome.message?.text ?? outcome.reason ?? '').slice(0, REASONING_CHARS),
      });
    }
  }
  return { complete: true, refusal: null, spoke, failures };
}

/**
 * Rework a rejected change and vote again, or hand it to the human.
 *
 * Automatic re-voting plus every member being able to write is a
 * budget-consuming loop with no exit unless it is capped, and the spec names
 * that as an anti-goal. The cap is read off the artifact's own cycle count,
 * so it survives a restart.
 */
async function rework(
  session: Session,
  artifact: Artifact,
  objections: string[],
): Promise<ReviewResult> {
  const { db, room } = session;

  if (artifact.proposerAgentId == null) {
    notice(session, 'nobody proposed this change, so there is nobody to rework it; '
      + 'it is yours to decide');
    return finish(session, move(session, artifact.id, 'escalated'));
  }
  if (artifact.cycles >= session.maxCycles) {
    notice(session, `@${nameOf(session, artifact.proposerAgentId)} has been rejected `
      + `${artifact.cycles + 1} times; escalating to you`);
    return finish(session, move(session, artifact.id, 'escalated'));
  }

  const proposer = roomMembers(db, room.id)
    .find(member => member.agentId === artifact.proposerAgentId);
  if (!proposer) {
    notice(session, 'the member that proposed this change is no longer in the room; '
      + 'it is yours to decide');
    return finish(session, move(session, artifact.id, 'escalated'));
  }

  const verdict = admit(session);
  if (!verdict.allow) {
    notice(session, `${verdict.reason}, so the rework turn did not run`);
    return finish(session, move(session, artifact.id, 'escalated'));
  }

  const run = session.deps.git ?? nodeGit;

  // Anything here can fail — the folder stopped being a repository, git
  // refused the checkout. Left unhandled it throws out of runReview with the
  // artifact persisted as `rejected`, which blocks the proposer from every
  // future turn with nothing said in the room.
  let worktree;
  try {
    worktree = await ensureWorktree(db, { room, member: proposer, git: run });
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    notice(session, `@${proposer.name} could not be given a worktree, so it cannot `
      + `rework this; it is yours to decide: ${why}`);
    return finish(session, move(session, artifact.id, 'escalated'));
  }

  const outcome = await runTurn(db, {
    room,
    member: proposer,
    instruction: reworkInstruction({
      objections, branch: worktree.branch, path: worktree.path,
    }),
    artifact: artifact.diff,
    summary: null,
    engines: session.deps.engines,
    spawn: session.deps.spawn,
    cwd: worktree.path,
    write: true,
  });
  session.turns.push(outcome);
  if (outcome.message) {
    session.deps.onEvent?.(room.id, { type: 'message', message: outcome.message });
  }
  session.deps.onEvent?.(room.id, {
    type: 'turn', status: outcome.status, author: proposer.name, reason: outcome.reason,
  });

  if (outcome.status === 'failed') {
    notice(session, `@${proposer.name} could not rework it: `
      + `${outcome.reason ?? 'no reason given'}; it is yours to decide`);
    return finish(session, move(session, artifact.id, 'escalated'));
  }

  // Quorum commits, not the member. A Codex member cannot commit in a linked
  // worktree at all — its sandbox cannot write the worktree's index.lock —
  // and a Claude member given a shell to commit with could equally run
  // `git -C <project> merge` and land its change with no vote.
  let changed: boolean;
  try {
    changed = await commitWorktree(
      worktree.path,
      `quorum: rework of ${artifact.title} (cycle ${artifact.cycles + 1})`,
      run,
    );
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    notice(session, `@${proposer.name}'s rework could not be committed, so nothing `
      + `changed; it is yours to decide: ${why}`);
    return finish(session, move(session, artifact.id, 'escalated'));
  }
  if (!changed) {
    notice(session, `@${proposer.name} changed no files, so the same change would `
      + `go back to the same vote; it is yours to decide`);
    return finish(session, move(session, artifact.id, 'escalated'));
  }

  bumpCycle(db, artifact.id);
  move(session, artifact.id, 'rework');

  // The diff is rebuilt from the branch: the whole point of the rework turn
  // is that it committed something, and re-voting on the old diff would ask
  // the room the same question twice.
  const rebuilt = await diffRef(room.projectPath, worktree.branch, run);
  session.db.prepare('UPDATE artifacts SET diff = ?, branch = ?, updated_at = ? WHERE id = ?')
    .run(rebuilt, worktree.branch, new Date().toISOString(), artifact.id);
  move(session, artifact.id, 'proposed');

  return round(session, requireArtifact(db, artifact.id));
}

function nameOf(session: Session, agentId: number): string {
  return roomMembers(session.db, session.room.id)
    .find(member => member.agentId === agentId)?.name ?? 'that member';
}

function finish(session: Session, artifact: Artifact): ReviewResult {
  return {
    artifact,
    polls: session.polls,
    turns: session.turns,
    notices: session.notices,
  };
}

/** One review-and-vote round over an artifact, recursing on a rework. */
async function round(session: Session, proposedArtifact: Artifact): Promise<ReviewResult> {
  const { db, room } = session;

  // Escalated is the normal end state for everything that needs the human —
  // no reviewers, a refused budget, a dirty tree, a merge that could not run.
  // Once they have dealt with the cause, looking again has to be possible.
  let artifact = getArtifact(db, proposedArtifact.id)!;
  if (artifact.state === 'escalated' || artifact.state === 'rework') {
    artifact = move(session, artifact.id, 'proposed');
  }
  artifact = move(session, artifact.id, 'under_review');

  // A member that owes the room a rework is not asked for anything else,
  // reviewing included: the spec's wording is "other turns", and reviewing
  // someone else's change while owing your own is exactly that.
  const blocked = new Map(
    blockedMembers(db, room.id)
      .filter(entry => entry.artifactId !== artifact.id)
      .map(entry => [entry.agentId, entry.reason] as const),
  );
  const reviewers = roomMembers(db, room.id)
    .filter(member => member.agentId !== artifact.proposerAgentId)
    .filter(member => {
      const reason = blocked.get(member.agentId);
      if (reason === undefined) return true;
      notice(session, `@${member.name} ${reason}, so it is not reviewing this`);
      return false;
    });
  if (reviewers.length === 0) {
    notice(session, 'no other member can review this; it is yours to decide');
    return finish(session, move(session, artifact.id, 'escalated'));
  }

  const poll = emitPoll(session, openPoll(db, {
    roomId: room.id,
    artifactId: artifact.id,
    question: `Approve "${artifact.title}"?`,
    options: [APPROVE, REJECT],
    cycle: artifact.cycles,
  }));
  session.polls.push(poll);

  const collected = await collectVotes(session, artifact, poll, reviewers);
  if (!collected.complete) {
    // Half a room's reviewers is not the room speaking, so the votes that did
    // come in are not tallied into a decision.
    notice(session, `${collected.refusal}, so the review stopped; it is yours to decide`);
    close(session, poll, `stopped: ${collected.refusal}`);
    return finish(session, move(session, artifact.id, 'escalated'));
  }

  artifact = move(session, artifact.id, 'voted');
  const votes = pollVotes(db, poll.id);

  // Nobody actually spoke. That is the environment failing, not the room
  // rejecting anything — and treating it as a rejection would hand the
  // proposer objections nobody made and spend a write-enabled turn on them.
  if (collected.spoke === 0) {
    const why = collected.failures.join('\n') || 'no member produced a reply';
    notice(session, `no member could review this, so there is nothing to answer; `
      + `it is yours to decide:\n${why}`);
    close(session, poll, `no vote: every reviewer turn failed`);
    return finish(session, move(session, artifact.id, 'escalated'));
  }

  if (memberOutcome(db, poll.id) === REJECT) {
    close(session, poll, 'rejected by the room');
    artifact = move(session, artifact.id, 'rejected');
    return rework(session, artifact, objectionsFrom(votes));
  }

  artifact = move(session, artifact.id, 'approved');
  if (!artifact.branch) {
    close(session, poll, 'approved; no branch to merge');
    return finish(session, artifact);
  }

  const integration = await currentBranch(room.projectPath, session.deps.git ?? nodeGit);
  const result = await integrate(session, artifact, poll);

  if (result.merged) {
    close(session, poll, `merged ${artifact.branch} into ${integration}`);
    return finish(session, move(session, artifact.id, 'merged'));
  }
  if (result.error !== null) {
    // Git could not merge for a reason that has nothing to do with the
    // change. Asking the proposer to rework it would spend a cycle on the
    // environment and hand it an objection nobody made.
    notice(session, `the merge could not run, so nothing was merged; `
      + `this one is yours to fix:\n${result.error}`);
    close(session, poll, `approved but could not be merged: ${result.error.split('\n').pop()}`);
    return finish(session, move(session, artifact.id, 'escalated'));
  }
  if (result.conflict === null) {
    notice(session, 'the project folder has uncommitted changes, so nothing was merged; '
      + 'it is yours to decide');
    close(session, poll, 'approved but not merged: uncommitted changes in the project folder');
    return finish(session, move(session, artifact.id, 'escalated'));
  }

  // The room said yes and git said no. The conflict is the objection, and the
  // change goes back through the normal cycle rather than being forced in.
  close(session, poll, 'approved but the merge conflicted');
  artifact = move(session, artifact.id, 'rejected');
  return rework(session, artifact, [`the merge conflicted:\n${result.conflict}`]);
}

function sessionFor(db: DatabaseSync, roomId: number, deps: ReviewDeps): Session {
  return {
    db,
    room: requireRoom(db, roomId),
    deps,
    limits: deps.limits ?? DEFAULT_LIMITS,
    fanOut: Math.max(1, deps.fanOut ?? 3),
    maxCycles: deps.maxCycles ?? DEFAULT_MAX_CYCLES,
    round: newRound(),
    reserved: 0,
    polls: [],
    turns: [],
    notices: [],
  };
}

/**
 * Review an artifact, and do what the room decided.
 *
 * A review is its own round: it starts with a fresh turn budget, which is
 * what makes the cost of one predictable in advance — one turn per reviewer,
 * plus one rework turn per cycle.
 */
export async function runReview(
  db: DatabaseSync,
  input: { roomId: number; artifactId: number; deps: ReviewDeps },
): Promise<ReviewResult> {
  const session = sessionFor(db, input.roomId, input.deps);
  return round(session, requireArtifact(db, input.artifactId));
}

/**
 * The human's decision, which overrides the room's.
 *
 * Stored in its own columns rather than folded into the tally, so the record
 * shows that the owner overruled the room instead of hiding it inside a
 * total.
 */
export async function humanDecision(
  db: DatabaseSync,
  input: { pollId: number; choice: string; reason?: string; deps: ReviewDeps },
): Promise<ReviewResult> {
  const poll = getPoll(db, input.pollId);
  if (!poll) throw new Error(`no poll with id ${input.pollId}`);
  if (poll.artifactId === null) throw new Error('that poll is not about an artifact');

  const session = sessionFor(db, poll.roomId, input.deps);
  let artifact = requireArtifact(db, poll.artifactId);
  const choice = normaliseChoice(input.choice, poll.options);
  if (choice === null) {
    throw new Error(`"${input.choice}" is not one of: ${poll.options.join(', ')}`);
  }
  if (artifact.state === 'merged') {
    throw new Error('that change is already merged, so the decision cannot be reversed here');
  }

  // The poll may already be closed with the room's own outcome; the override
  // is recorded on it either way, and `closePoll` refuses a second close.
  const outcome = choice === APPROVE ? 'approved by you' : 'rejected by you';
  if (poll.state === 'open') close(session, poll, outcome, { choice, reason: input.reason });
  else {
    db.prepare('UPDATE polls SET human_choice = ?, human_reason = ?, outcome = ? WHERE id = ?')
      .run(choice, input.reason ?? null, `${poll.outcome}; ${outcome}`, poll.id);
    session.polls.push(emitPoll(session, getPoll(db, poll.id)!));
  }

  if (choice === REJECT) {
    if (artifact.state !== 'rejected') artifact = move(session, artifact.id, 'rejected');
    return rework(session, artifact, [`@you: ${input.reason ?? 'rejected without a reason given'}`]);
  }

  artifact = move(session, artifact.id, 'approved');
  if (!artifact.branch) {
    notice(session, 'approved by you; there is no branch to merge');
    return finish(session, artifact);
  }

  const run = input.deps.git ?? nodeGit;
  const integration = await currentBranch(session.room.projectPath, run);
  const result = await integrate(session, artifact, poll);
  if (result.merged) {
    notice(session, `merged ${artifact.branch} into ${integration} on your decision`);
    return finish(session, move(session, artifact.id, 'merged'));
  }
  notice(session, result.conflict !== null
    ? `the merge conflicted, so nothing was merged:\n${result.conflict}`
    : result.error !== null
      ? `the merge could not run, so nothing was merged:\n${result.error}`
      : 'the project folder has uncommitted changes, so nothing was merged');
  return finish(session, move(session, artifact.id, 'rejected'));
}

/**
 * Run a slash command typed into the room.
 *
 * The human's message is posted first either way, so the transcript shows
 * what they asked for even when the command could not run.
 */
export async function handleCommand(
  db: DatabaseSync,
  input: { roomId: number; author: string; text: string; deps: ReviewDeps },
): Promise<CommandResult> {
  const command = parseCommand(input.text);
  const message = appendMessage(db, {
    roomId: input.roomId, author: input.author, text: input.text,
  });
  input.deps.onEvent?.(input.roomId, { type: 'message', message });

  if (!command || command.arg === '') {
    const text = 'say what to review: /review <git-ref>, a branch or a commit';
    input.deps.onEvent?.(input.roomId, { type: 'notice', text });
    return { message, turns: [], notices: [text], review: null };
  }

  const artifact = await proposeArtifact(db, {
    roomId: input.roomId,
    title: command.arg,
    ref: command.arg,
    git: input.deps.git,
  });
  input.deps.onEvent?.(input.roomId, { type: 'artifact', artifact });

  const review = await runReview(db, {
    roomId: input.roomId, artifactId: artifact.id, deps: input.deps,
  });
  return {
    message,
    turns: review.turns,
    notices: review.notices,
    review,
  };
}
