import type { DatabaseSync } from 'node:sqlite';

/**
 * An artifact is the thing a room decides about: a diff with a state, not
 * just message text.
 *
 * The state machine here is what makes the spec's "polls bind" true. A
 * design that hard-gates mentions rather than asking members to behave
 * should not then rely on asking members to respect a vote, so a rejected
 * artifact's proposer is blocked by `blockedMembers` plus the router's use
 * of it — never by a sentence in a prompt.
 */

export type ArtifactState =
  | 'draft'
  | 'proposed'
  | 'under_review'
  | 'voted'
  | 'approved'
  | 'merged'
  | 'rejected'
  | 'rework'
  | 'escalated';

export type Artifact = {
  id: number;
  roomId: number;
  title: string;
  proposerAgentId: number | null;
  gitRef: string | null;
  branch: string | null;
  diff: string;
  state: ArtifactState;
  cycles: number;
  createdAt: string;
  updatedAt: string;
};

/**
 * Every move an artifact may make.
 *
 * Four edges are worth naming. `approved → rejected` is the merge that no
 * longer applies: the conflict becomes the objection and the change goes back
 * through the normal cycle rather than being forced in. `rejected → approved`
 * and `escalated → approved` are the human's override, which the spec gives
 * them. `under_review → escalated` and `approved → escalated` are the review
 * that could not finish — no other member could review it, the turn budget
 * ran out mid-round, or the merge could not be attempted at all — which the
 * spec says hands the decision to the human. `voted → escalated` is the same
 * thing once more: a poll every reviewer's turn failed out of is the
 * environment failing, not the room deciding. `merged` is terminal: a merged
 * change is history, and anything further is a new artifact.
 */
export const LEGAL: Record<ArtifactState, readonly ArtifactState[]> = {
  draft: ['proposed'],
  proposed: ['under_review'],
  under_review: ['voted', 'escalated'],
  voted: ['approved', 'rejected', 'escalated'],
  approved: ['merged', 'rejected', 'escalated'],
  rejected: ['rework', 'approved', 'escalated'],
  rework: ['proposed'],
  escalated: ['proposed', 'approved', 'rejected'],
  merged: [],
};

type ArtifactRow = {
  id: number;
  room_id: number;
  title: string;
  proposer_agent_id: number | null;
  git_ref: string | null;
  branch: string | null;
  diff: string;
  state: string;
  cycles: number;
  created_at: string;
  updated_at: string;
};

const SELECT = `
  SELECT id, room_id, title, proposer_agent_id, git_ref, branch, diff, state,
         cycles, created_at, updated_at
    FROM artifacts`;

function toArtifact(row: ArtifactRow): Artifact {
  return {
    id: row.id,
    roomId: row.room_id,
    title: row.title,
    proposerAgentId: row.proposer_agent_id,
    gitRef: row.git_ref,
    branch: row.branch,
    diff: row.diff,
    state: row.state as ArtifactState,
    cycles: row.cycles,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createArtifact(
  db: DatabaseSync,
  input: {
    roomId: number;
    title: string;
    diff: string;
    proposerAgentId?: number | null;
    gitRef?: string | null;
    branch?: string | null;
  },
): Artifact {
  const now = new Date().toISOString();
  const result = db.prepare(
    `INSERT INTO artifacts
       (room_id, title, proposer_agent_id, git_ref, branch, diff, state, cycles,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'draft', 0, ?, ?)`,
  ).run(
    input.roomId, input.title, input.proposerAgentId ?? null,
    input.gitRef ?? null, input.branch ?? null, input.diff, now, now,
  );
  return getArtifact(db, Number(result.lastInsertRowid))!;
}

export function getArtifact(db: DatabaseSync, id: number): Artifact | null {
  const row = db.prepare(`${SELECT} WHERE id = ?`).get(id) as ArtifactRow | undefined;
  return row ? toArtifact(row) : null;
}

/** A room's artifacts, newest first — the order the UI strip shows them in. */
export function listArtifacts(db: DatabaseSync, roomId: number): Artifact[] {
  return (db.prepare(`${SELECT} WHERE room_id = ? ORDER BY id DESC`)
    .all(roomId) as ArtifactRow[]).map(toArtifact);
}

/** Move an artifact, refusing anything `LEGAL` does not allow. */
export function transition(db: DatabaseSync, id: number, to: ArtifactState): Artifact {
  const artifact = getArtifact(db, id);
  if (!artifact) throw new Error(`no artifact with id ${id}`);
  if (!LEGAL[artifact.state].includes(to)) {
    throw new Error(`an artifact cannot go from ${artifact.state} to ${to}`);
  }
  db.prepare('UPDATE artifacts SET state = ?, updated_at = ? WHERE id = ?')
    .run(to, new Date().toISOString(), id);
  return getArtifact(db, id)!;
}

/** Count one completed rework round. The cycle cap is read off this. */
export function bumpCycle(db: DatabaseSync, id: number): Artifact {
  if (!getArtifact(db, id)) throw new Error(`no artifact with id ${id}`);
  db.prepare('UPDATE artifacts SET cycles = cycles + 1, updated_at = ? WHERE id = ?')
    .run(new Date().toISOString(), id);
  return getArtifact(db, id)!;
}

/**
 * Members the room will not route turns to.
 *
 * Only `rejected` blocks: that is the state where the proposer owes the room
 * a rework turn. `escalated` deliberately does not — the room has stopped and
 * handed the decision to the human, and gagging the proposer would also stop
 * the human conferring with it about the very thing that was escalated.
 */
export function blockedMembers(
  db: DatabaseSync,
  roomId: number,
): { agentId: number; artifactId: number; reason: string }[] {
  const rows = db.prepare(
    `SELECT proposer_agent_id AS agent_id, id, title
       FROM artifacts
      WHERE room_id = ? AND state = 'rejected' AND proposer_agent_id IS NOT NULL
      ORDER BY id`,
  ).all(roomId) as { agent_id: number; id: number; title: string }[];
  return rows.map(row => ({
    agentId: row.agent_id,
    artifactId: row.id,
    reason: `has a rejected change waiting for rework: ${row.title}`,
  }));
}
