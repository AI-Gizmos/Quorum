import type { DatabaseSync } from 'node:sqlite';
import type { Artifact } from './artifacts.ts';
import { getArtifact } from './artifacts.ts';

/**
 * Polls, votes, and the record they leave behind.
 *
 * The record is the reason Quorum exists rather than being the thirteenth
 * agent group chat: it keeps the question, every member's vote and reasoning,
 * which model each was running, the human's decision where it differed, and
 * what the room did as a result. The human's decision is a separate column
 * from the tally precisely so an override is visible rather than hidden
 * inside a total.
 */

export const APPROVE = 'approve';
export const REJECT = 'reject';
export const ABSTAIN = 'abstain';

export type Poll = {
  id: number;
  roomId: number;
  artifactId: number | null;
  question: string;
  options: string[];
  cycle: number;
  state: 'open' | 'closed';
  outcome: string | null;
  humanChoice: string | null;
  humanReason: string | null;
  closedAt: string | null;
  createdAt: string;
};

export type Vote = {
  pollId: number;
  agentId: number | null;
  voter: string;
  model: string;
  choice: string;
  reasoning: string;
  createdAt: string;
};

export type Decision = {
  poll: Poll;
  votes: Vote[];
  artifact: Artifact | null;
  memberTally: Record<string, number>;
};

/** Words a model is likely to use for each of the two default options. */
const SYNONYMS: Record<string, string> = {
  yes: APPROVE, lgtm: APPROVE, ship: APPROVE, approved: APPROVE,
  no: REJECT, block: REJECT, changes: REJECT, rejected: REJECT,
};

const DEFAULT_LIMIT = 50;

type PollRow = {
  id: number;
  room_id: number;
  artifact_id: number | null;
  question: string;
  options: string;
  cycle: number;
  state: string;
  outcome: string | null;
  human_choice: string | null;
  human_reason: string | null;
  closed_at: string | null;
  created_at: string;
};

type VoteRow = {
  poll_id: number;
  agent_id: number | null;
  voter: string;
  model: string;
  choice: string;
  reasoning: string;
  created_at: string;
};

const SELECT_POLL = `
  SELECT id, room_id, artifact_id, question, options, cycle, state, outcome,
         human_choice, human_reason, closed_at, created_at
    FROM polls`;

function toPoll(row: PollRow): Poll {
  let options: string[];
  try {
    const parsed = JSON.parse(row.options);
    options = Array.isArray(parsed) ? parsed.map(String) : [APPROVE, REJECT];
  } catch {
    options = [APPROVE, REJECT];
  }
  return {
    id: row.id,
    roomId: row.room_id,
    artifactId: row.artifact_id,
    question: row.question,
    options,
    cycle: row.cycle,
    state: row.state === 'closed' ? 'closed' : 'open',
    outcome: row.outcome,
    humanChoice: row.human_choice,
    humanReason: row.human_reason,
    closedAt: row.closed_at,
    createdAt: row.created_at,
  };
}

function toVote(row: VoteRow): Vote {
  return {
    pollId: row.poll_id,
    agentId: row.agent_id,
    voter: row.voter,
    model: row.model,
    choice: row.choice,
    reasoning: row.reasoning,
    createdAt: row.created_at,
  };
}

/**
 * Read a member's stated vote, or null when it cannot be read.
 *
 * Null is the honest answer for anything that is not clearly one of the
 * options: `castVote` turns it into a recorded abstention. Guessing at
 * "maybe later" would put a vote in the record that no member cast, and a
 * misread vote is worse than a missing one.
 */
export function normaliseChoice(
  raw: string | null | undefined,
  options: string[] = [APPROVE, REJECT],
): string | null {
  const text = (raw ?? '').trim().toLowerCase();
  if (text === '') return null;
  const exact = options.find(option => option.toLowerCase() === text);
  if (exact) return exact;
  const synonym = SYNONYMS[text];
  return synonym && options.includes(synonym) ? synonym : null;
}

export function openPoll(
  db: DatabaseSync,
  input: {
    roomId: number;
    artifactId?: number | null;
    question: string;
    options?: string[];
    cycle?: number;
  },
): Poll {
  const options = input.options && input.options.length > 0
    ? input.options
    : [APPROVE, REJECT];
  const result = db.prepare(
    `INSERT INTO polls (room_id, artifact_id, question, options, cycle, state, created_at)
     VALUES (?, ?, ?, ?, ?, 'open', ?)`,
  ).run(
    input.roomId, input.artifactId ?? null, input.question,
    JSON.stringify(options), input.cycle ?? 0, new Date().toISOString(),
  );
  return getPoll(db, Number(result.lastInsertRowid))!;
}

export function getPoll(db: DatabaseSync, id: number): Poll | null {
  const row = db.prepare(`${SELECT_POLL} WHERE id = ?`).get(id) as PollRow | undefined;
  return row ? toPoll(row) : null;
}

/**
 * Record one member's vote.
 *
 * `voter` and `model` are stored as they were at the time, alongside the
 * agent id. The spec requires the record to say which model each member was
 * running; reading that from the live registry row would rewrite history the
 * next time the human re-pins a member's model or renames it.
 */
export function castVote(
  db: DatabaseSync,
  input: {
    pollId: number;
    agentId: number | null;
    voter: string;
    model: string;
    choice: string | null;
    reasoning: string;
  },
): Vote {
  const poll = getPoll(db, input.pollId);
  if (!poll) throw new Error(`no poll with id ${input.pollId}`);
  const choice = normaliseChoice(input.choice, poll.options) ?? ABSTAIN;
  const createdAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO votes (poll_id, agent_id, voter, model, choice, reasoning, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(input.pollId, input.agentId, input.voter, input.model, choice, input.reasoning, createdAt);
  return {
    pollId: input.pollId,
    agentId: input.agentId,
    voter: input.voter,
    model: input.model,
    choice,
    reasoning: input.reasoning,
    createdAt,
  };
}

export function pollVotes(db: DatabaseSync, pollId: number): Vote[] {
  return (db.prepare(
    `SELECT poll_id, agent_id, voter, model, choice, reasoning, created_at
       FROM votes WHERE poll_id = ? ORDER BY id`,
  ).all(pollId) as VoteRow[]).map(toVote);
}

export function tally(db: DatabaseSync, pollId: number): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const vote of pollVotes(db, pollId)) {
    counts[vote.choice] = (counts[vote.choice] ?? 0) + 1;
  }
  return counts;
}

/**
 * What the members decided.
 *
 * Approval requires strictly more approvals than rejections. A tie, an
 * all-abstain poll and a poll nobody voted in are all `REJECT` — failing
 * closed is the only safe default for a mechanism whose whole job is to gate
 * a merge, and it is what keeps "polls bind" from degrading into "a quiet
 * room merges things".
 */
export function memberOutcome(db: DatabaseSync, pollId: number): typeof APPROVE | typeof REJECT {
  const counts = tally(db, pollId);
  return (counts[APPROVE] ?? 0) > (counts[REJECT] ?? 0) ? APPROVE : REJECT;
}

/**
 * Close a poll with what the room did as a result.
 *
 * Refuses a second close: the outcome is the durable record of a decision,
 * and a code path that can quietly rewrite it is a code path that can lose
 * one.
 */
export function closePoll(
  db: DatabaseSync,
  input: {
    pollId: number;
    outcome: string;
    humanChoice?: string | null;
    humanReason?: string | null;
  },
): Poll {
  const poll = getPoll(db, input.pollId);
  if (!poll) throw new Error(`no poll with id ${input.pollId}`);
  if (poll.state === 'closed') throw new Error(`poll ${input.pollId} is already closed`);
  db.prepare(
    `UPDATE polls
        SET state = 'closed', outcome = ?, human_choice = ?, human_reason = ?, closed_at = ?
      WHERE id = ?`,
  ).run(
    input.outcome, input.humanChoice ?? null, input.humanReason ?? null,
    new Date().toISOString(), input.pollId,
  );
  return getPoll(db, input.pollId)!;
}

/**
 * The decision record: closed polls, newest first, with everything that
 * made them.
 *
 * Searching covers the question, every vote's reasoning and the artifact
 * title, because what a human remembers weeks later is usually the objection
 * someone raised, not the wording of the question.
 */
export function searchDecisions(
  db: DatabaseSync,
  input: { roomId?: number; query?: string; limit?: number },
): Decision[] {
  const clauses = ["p.state = 'closed'"];
  const params: (string | number)[] = [];

  if (input.roomId !== undefined) {
    clauses.push('p.room_id = ?');
    params.push(input.roomId);
  }
  const query = (input.query ?? '').trim();
  if (query !== '') {
    clauses.push(`(
      p.question LIKE ?
      OR COALESCE(a.title, '') LIKE ?
      OR EXISTS (SELECT 1 FROM votes v WHERE v.poll_id = p.id AND v.reasoning LIKE ?)
    )`);
    const like = `%${query}%`;
    params.push(like, like, like);
  }

  const rows = db.prepare(`
    SELECT p.id, p.room_id, p.artifact_id, p.question, p.options, p.cycle, p.state,
           p.outcome, p.human_choice, p.human_reason, p.closed_at, p.created_at
      FROM polls p
      LEFT JOIN artifacts a ON a.id = p.artifact_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY p.id DESC
     LIMIT ?
  `).all(...params, input.limit ?? DEFAULT_LIMIT) as PollRow[];

  return rows.map(row => {
    const poll = toPoll(row);
    return {
      poll,
      votes: pollVotes(db, poll.id),
      artifact: poll.artifactId === null ? null : getArtifact(db, poll.artifactId),
      memberTally: tally(db, poll.id),
    };
  });
}
