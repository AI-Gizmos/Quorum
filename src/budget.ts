/**
 * Turn budgets.
 *
 * The spike established that spend tracks the *number of turns* almost
 * independently of how long a room has been running: roughly 80% of every
 * turn is the agent's own preamble. So the budget is denominated in turns,
 * and `admitTurn` only ever allows or refuses — it never quietly downgrades
 * a member to a cheaper model to squeeze one more turn out of a round.
 */

import type { DatabaseSync } from 'node:sqlite';

export type Limits = {
  maxRoundTurns: number;
  maxDepth: number;
  maxDailyTurns: number;
};

export const DEFAULT_LIMITS: Limits = {
  maxRoundTurns: 12,
  maxDepth: 2,
  maxDailyTurns: 200,
};

/** How much a single round has spent. A human message starts a new one. */
export type Round = {
  turns: number;
  depth: number;
};

/** Warn once a round has spent this share of its turn ceiling. */
const WARN_AT = 0.8;

export function newRound(): Round {
  return { turns: 0, depth: 0 };
}

/** Record a turn taken at `depth`. Returns a new Round; never mutates. */
export function spend(round: Round, depth: number): Round {
  return {
    turns: round.turns + 1,
    depth: Math.max(round.depth, depth),
  };
}

/**
 * May another turn be taken in this round?
 *
 * Members tagging each other is an unbounded turn generator, so the depth
 * ceiling is a safety mechanism rather than a tuning knob: without it,
 * `@a → @b → @a` runs until the daily budget is gone.
 */
export function admitTurn(
  round: Round,
  dailyTurns: number,
  limits: Limits = DEFAULT_LIMITS,
): { allow: boolean; warn: boolean; reason?: string } {
  if (round.turns >= limits.maxRoundTurns) {
    return {
      allow: false,
      warn: false,
      reason: `round turn budget spent (${round.turns}/${limits.maxRoundTurns})`,
    };
  }
  if (round.depth >= limits.maxDepth) {
    return {
      allow: false,
      warn: false,
      reason: `cascade depth limit reached (${round.depth}/${limits.maxDepth})`,
    };
  }
  if (dailyTurns >= limits.maxDailyTurns) {
    return {
      allow: false,
      warn: false,
      reason: `daily turn budget spent (${dailyTurns}/${limits.maxDailyTurns})`,
    };
  }
  return { allow: true, warn: round.turns >= limits.maxRoundTurns * WARN_AT };
}

/**
 * Turns taken in this room today, which the daily budget is measured
 * against.
 *
 * Lives here rather than in the router because a review spends from the same
 * allowance as a chat cascade: the daily ceiling is a property of the room's
 * budget, not of one code path into it.
 */
export function turnsToday(db: DatabaseSync, roomId: number): number {
  const today = new Date().toISOString().slice(0, 10);
  const row = db.prepare(
    'SELECT COUNT(*) AS n FROM turns WHERE room_id = ? AND created_at LIKE ?',
  ).get(roomId, `${today}%`) as { n: number };
  return row.n;
}
