import { test } from 'node:test';
import assert from 'node:assert';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from '../src/db.ts';
import { importAgent } from '../src/registry.ts';
import { createRoom } from '../src/rooms.ts';
import {
  LEGAL, blockedMembers, bumpCycle, createArtifact, getArtifact, listArtifacts, transition,
} from '../src/artifacts.ts';

function fresh(): { db: DatabaseSync; roomId: number; agentId: number } {
  const db = openDb(':memory:');
  migrate(db);
  const agent = importAgent(db, { engine: 'codex', model: 'm', name: 'Nadia' });
  const room = createRoom(db,
    { name: 'r', projectPath: process.cwd(), memberIds: [agent.id] });
  return { db, roomId: room.id, agentId: agent.id };
}

test('an artifact starts as a draft and walks the happy path to merged', () => {
  const { db, roomId } = fresh();
  const a = createArtifact(db, { roomId, title: 'cap the diff', diff: 'diff --git a/x b/x' });
  assert.equal(a.state, 'draft');
  assert.equal(a.cycles, 0);
  for (const to of ['proposed', 'under_review', 'voted', 'approved', 'merged'] as const) {
    assert.equal(transition(db, a.id, to).state, to);
  }
});

test('an illegal move is refused by name and changes nothing', () => {
  const { db, roomId } = fresh();
  const a = createArtifact(db, { roomId, title: 't', diff: 'd' });
  assert.throws(() => transition(db, a.id, 'merged'), /draft.*merged/);
  assert.equal(getArtifact(db, a.id)!.state, 'draft');
});

test('a rejected change can be reworked and re-proposed, and merged is terminal', () => {
  assert.deepEqual([...LEGAL.rejected], ['rework', 'approved', 'escalated']);
  assert.deepEqual([...LEGAL.merged], []);
  assert.deepEqual([...LEGAL.rework], ['proposed']);
  assert.deepEqual([...LEGAL.escalated], ['proposed', 'approved', 'rejected']);
});

test('a review that cannot finish escalates from where it stopped', () => {
  // A room with no reviewers, or one whose turn budget runs out mid-review,
  // never reaches a vote; an approved change whose merge cannot run has
  // nowhere else to go either. Both are the human's to decide.
  const { db, roomId } = fresh();
  const stalled = createArtifact(db, { roomId, title: 't', diff: 'd' });
  transition(db, stalled.id, 'proposed');
  transition(db, stalled.id, 'under_review');
  assert.equal(transition(db, stalled.id, 'escalated').state, 'escalated');

  const unmergeable = createArtifact(db, { roomId, title: 't2', diff: 'd' });
  for (const to of ['proposed', 'under_review', 'voted', 'approved'] as const) {
    transition(db, unmergeable.id, to);
  }
  assert.equal(transition(db, unmergeable.id, 'escalated').state, 'escalated');

  // Every reviewer's turn failed: the poll closed with nothing in it, which
  // is the environment failing rather than the room deciding.
  const unvoted = createArtifact(db, { roomId, title: 't3', diff: 'd' });
  for (const to of ['proposed', 'under_review', 'voted'] as const) {
    transition(db, unvoted.id, to);
  }
  assert.equal(transition(db, unvoted.id, 'escalated').state, 'escalated');
});

test('an escalated artifact can be proposed again once the human has acted', () => {
  assert.ok(LEGAL.escalated.includes('proposed'));
});

test('a rejected artifact blocks its proposer, and nothing else does', () => {
  const { db, roomId, agentId } = fresh();
  const a = createArtifact(db,
    { roomId, title: 'cap the diff', diff: 'd', proposerAgentId: agentId });
  transition(db, a.id, 'proposed');
  transition(db, a.id, 'under_review');
  transition(db, a.id, 'voted');
  assert.deepEqual(blockedMembers(db, roomId), []);

  transition(db, a.id, 'rejected');
  const blocked = blockedMembers(db, roomId);
  assert.deepEqual(blocked.map(b => b.agentId), [agentId]);
  assert.match(blocked[0]!.reason, /rework: cap the diff/);
  assert.equal(blocked[0]!.artifactId, a.id);

  transition(db, a.id, 'rework');
  assert.deepEqual(blockedMembers(db, roomId), []);
});

test('an escalated artifact does not block, because the room has handed it to the human', () => {
  // Escalation stops the automatic cycle; gagging the proposer would also
  // stop the human conferring with it about the thing that was escalated.
  const { db, roomId, agentId } = fresh();
  const a = createArtifact(db, { roomId, title: 't', diff: 'd', proposerAgentId: agentId });
  for (const to of ['proposed', 'under_review', 'voted', 'rejected', 'escalated'] as const) {
    transition(db, a.id, to);
  }
  assert.deepEqual(blockedMembers(db, roomId), []);
});

test('an artifact with no proposer blocks nobody', () => {
  const { db, roomId } = fresh();
  const a = createArtifact(db, { roomId, title: 'pasted diff', diff: 'd' });
  for (const to of ['proposed', 'under_review', 'voted', 'rejected'] as const) {
    transition(db, a.id, to);
  }
  assert.deepEqual(blockedMembers(db, roomId), []);
});

test('a block is scoped to its room', () => {
  const { db, roomId, agentId } = fresh();
  const other = createRoom(db,
    { name: 'other', projectPath: process.cwd(), memberIds: [agentId] });
  const a = createArtifact(db, { roomId, title: 't', diff: 'd', proposerAgentId: agentId });
  for (const to of ['proposed', 'under_review', 'voted', 'rejected'] as const) {
    transition(db, a.id, to);
  }
  assert.equal(blockedMembers(db, roomId).length, 1);
  assert.deepEqual(blockedMembers(db, other.id), []);
});

test('bumpCycle counts rework rounds, and the ref and branch survive a round trip', () => {
  const { db, roomId, agentId } = fresh();
  const a = createArtifact(db, {
    roomId, title: 't', diff: 'd', proposerAgentId: agentId,
    gitRef: 'feature-x', branch: 'quorum/nadia',
  });
  assert.equal(a.gitRef, 'feature-x');
  assert.equal(a.branch, 'quorum/nadia');
  assert.equal(bumpCycle(db, a.id).cycles, 1);
  assert.equal(bumpCycle(db, a.id).cycles, 2);
  assert.equal(getArtifact(db, a.id)!.cycles, 2);
});

test('listArtifacts returns a room own artifacts, newest first', () => {
  const { db, roomId } = fresh();
  const first = createArtifact(db, { roomId, title: 'one', diff: 'd' });
  const second = createArtifact(db, { roomId, title: 'two', diff: 'd' });
  assert.deepEqual(listArtifacts(db, roomId).map(a => a.id), [second.id, first.id]);
});

test('transition refuses an artifact that does not exist', () => {
  const { db } = fresh();
  assert.throws(() => transition(db, 9999, 'proposed'), /no artifact with id 9999/);
});
