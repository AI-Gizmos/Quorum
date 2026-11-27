import { test } from 'node:test';
import assert from 'node:assert';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from '../src/db.ts';
import { importAgent, renameAgent } from '../src/registry.ts';
import { createRoom } from '../src/rooms.ts';
import { createArtifact } from '../src/artifacts.ts';
import {
  ABSTAIN, APPROVE, REJECT, castVote, closePoll, getPoll, memberOutcome, normaliseChoice,
  openPoll, pollVotes, searchDecisions, tally,
} from '../src/polls.ts';

function fresh(): { db: DatabaseSync; roomId: number; agentId: number } {
  const db = openDb(':memory:');
  migrate(db);
  const agent = importAgent(db, { engine: 'claude', model: 'sonnet-5-5', name: 'Nadia' });
  const room = createRoom(db,
    { name: 'r', projectPath: process.cwd(), memberIds: [agent.id] });
  return { db, roomId: room.id, agentId: agent.id };
}

function vote(
  db: DatabaseSync,
  pollId: number,
  voter: string,
  choice: string | null,
  reasoning = 'because',
  model = 'sonnet-5-5',
): void {
  castVote(db, { pollId, agentId: null, voter, model, choice, reasoning });
}

// Review Focus 4
test('a missing, empty or unrecognised vote becomes abstain rather than a guess', () => {
  const { db, roomId, agentId } = fresh();
  assert.equal(normaliseChoice('Approve'), APPROVE);
  assert.equal(normaliseChoice('  LGTM '), APPROVE);
  assert.equal(normaliseChoice('reject'), REJECT);
  assert.equal(normaliseChoice('no'), REJECT);
  assert.equal(normaliseChoice(null), null);
  assert.equal(normaliseChoice(''), null);
  assert.equal(normaliseChoice(undefined), null);
  assert.equal(normaliseChoice('maybe later'), null);

  const poll = openPoll(db, { roomId, question: 'Approve "t"?' });
  const cast = castVote(db, { pollId: poll.id, agentId, voter: 'Nadia',
    model: 'sonnet-5-5', choice: 'maybe later', reasoning: 'unsure' });
  assert.equal(cast.choice, ABSTAIN);
});

test('an option outside the poll own options does not count as that option', () => {
  const { db, roomId } = fresh();
  const poll = openPoll(db, { roomId, question: 'which?', options: ['keep', 'drop'] });
  assert.equal(normaliseChoice('keep', poll.options), 'keep');
  assert.equal(normaliseChoice('approve', poll.options), null,
    'approve is not an option in this poll');
});

// Review Focus 4
test('a tie and an all-abstain poll both come out as reject, never approval', () => {
  const { db, roomId } = fresh();
  const tied = openPoll(db, { roomId, question: 'tied?' });
  vote(db, tied.id, 'Nadia', APPROVE);
  vote(db, tied.id, 'Ada', REJECT);
  assert.equal(memberOutcome(db, tied.id), REJECT);

  const abstained = openPoll(db, { roomId, question: 'abstained?' });
  vote(db, abstained.id, 'Nadia', null);
  vote(db, abstained.id, 'Ada', 'who knows');
  assert.equal(memberOutcome(db, abstained.id), REJECT);

  const empty = openPoll(db, { roomId, question: 'nobody?' });
  assert.equal(memberOutcome(db, empty.id), REJECT);
});

test('the tally counts every choice and the majority of non-abstentions decides', () => {
  const { db, roomId } = fresh();
  const poll = openPoll(db, { roomId, question: 'q' });
  vote(db, poll.id, 'Nadia', APPROVE);
  vote(db, poll.id, 'Ada', APPROVE);
  vote(db, poll.id, 'Rex', ABSTAIN);
  assert.deepEqual(tally(db, poll.id), { approve: 2, abstain: 1 });
  assert.equal(memberOutcome(db, poll.id), APPROVE);
});

test('the human decision is stored beside the member tally, not inside it', () => {
  const { db, roomId } = fresh();
  const artifact = createArtifact(db, { roomId, title: 'cap the diff', diff: 'd' });
  const poll = openPoll(db, { roomId, artifactId: artifact.id, question: 'Approve "cap the diff"?' });
  vote(db, poll.id, 'Nadia', REJECT);
  const closed = closePoll(db, { pollId: poll.id, outcome: 'merged by override',
    humanChoice: APPROVE, humanReason: 'ships today' });
  assert.equal(closed.humanChoice, APPROVE);
  assert.equal(closed.humanReason, 'ships today');
  assert.equal(closed.state, 'closed');
  assert.ok(closed.closedAt);
  assert.deepEqual(tally(db, poll.id), { reject: 1 });

  const [decision] = searchDecisions(db, { roomId });
  assert.equal(decision!.memberTally.reject, 1);
  assert.equal(decision!.poll.humanChoice, APPROVE);
  assert.equal(decision!.artifact!.title, 'cap the diff');
});

test('a vote records the name and model as they were, and a rename does not rewrite it', () => {
  const { db, roomId, agentId } = fresh();
  const poll = openPoll(db, { roomId, question: 'q' });
  castVote(db, { pollId: poll.id, agentId, voter: 'Nadia', model: 'sonnet-5-5',
    choice: APPROVE, reasoning: 'fine by me' });
  renameAgent(db, agentId, 'Ada');
  const [cast] = pollVotes(db, poll.id);
  assert.equal(cast!.voter, 'Nadia');
  assert.equal(cast!.model, 'sonnet-5-5');
  assert.equal(cast!.agentId, agentId);
});

test('decisions are searchable by question, by reasoning and by artifact title', () => {
  const { db, roomId } = fresh();
  const artifact = createArtifact(db, { roomId, title: 'entropy maths', diff: 'd' });
  const first = openPoll(db, { roomId, artifactId: artifact.id, question: 'Approve "entropy maths"?' });
  vote(db, first.id, 'Nadia', APPROVE, 'the rounding is wrong');
  closePoll(db, { pollId: first.id, outcome: 'merged' });

  const second = openPoll(db, { roomId, question: 'ship the readme?' });
  vote(db, second.id, 'Ada', REJECT, 'no install steps');
  closePoll(db, { pollId: second.id, outcome: 'rejected' });

  assert.deepEqual(searchDecisions(db, { query: 'entropy' }).map(d => d.poll.id), [first.id]);
  assert.deepEqual(searchDecisions(db, { query: 'rounding' }).map(d => d.poll.id), [first.id]);
  assert.deepEqual(searchDecisions(db, { query: 'readme' }).map(d => d.poll.id), [second.id]);
  assert.equal(searchDecisions(db, { query: 'nothing here' }).length, 0);
  assert.deepEqual(searchDecisions(db, {}).map(d => d.poll.id), [second.id, first.id]);
});

test('only closed polls are decisions', () => {
  const { db, roomId } = fresh();
  const closed = openPoll(db, { roomId, question: 'closed one?' });
  closePoll(db, { pollId: closed.id, outcome: 'merged' });
  openPoll(db, { roomId, question: 'still open?' });
  const decisions = searchDecisions(db, { roomId });
  assert.equal(decisions.length, 1);
  assert.ok(decisions.every(d => d.poll.state === 'closed'));
});

test('a poll keeps its options and cycle across a round trip', () => {
  const { db, roomId } = fresh();
  const poll = openPoll(db, { roomId, question: 'q', options: ['keep', 'drop'], cycle: 2 });
  assert.deepEqual(getPoll(db, poll.id)!.options, ['keep', 'drop']);
  assert.equal(getPoll(db, poll.id)!.cycle, 2);
  assert.deepEqual(openPoll(db, { roomId, question: 'default' }).options, [APPROVE, REJECT]);
});

test('closing a poll twice is refused, so an outcome cannot be quietly rewritten', () => {
  const { db, roomId } = fresh();
  const poll = openPoll(db, { roomId, question: 'q' });
  closePoll(db, { pollId: poll.id, outcome: 'merged' });
  assert.throws(() => closePoll(db, { pollId: poll.id, outcome: 'rejected' }), /already closed/);
  assert.equal(getPoll(db, poll.id)!.outcome, 'merged');
});
