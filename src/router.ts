import type { DatabaseSync } from 'node:sqlite';
import type { Limits } from './budget.ts';
import { DEFAULT_LIMITS, admitTurn, newRound, spend } from './budget.ts';
import { parseMentions, resolveMentions, unknownMentions } from './mentions.ts';
import type { Member, Room } from './rooms.ts';
import { listRooms, roomMembers } from './rooms.ts';
import type { Message } from './transcript.ts';
import { appendMessage } from './transcript.ts';
import type { EngineAdapter } from './engines/types.ts';
import type { SpawnFn, TurnOutcome } from './turn.ts';
import { runTurn } from './turn.ts';

/** What the room emits as it happens, so a viewer sees a round unfold. */
export type RoomEvent =
  | { type: 'message'; message: Message }
  | {
      type: 'turn';
      status: TurnOutcome['status'];
      author: string | null;
      reason: string | null;
    }
  | { type: 'notice'; text: string };

export type Deps = {
  engines: Record<string, EngineAdapter>;
  spawn?: SpawnFn;
  limits?: Limits;
  fanOut?: number;
  /**
   * Called as the round unfolds rather than when it finishes. A round can
   * take a minute; a viewer should not wait for all of it to see the first
   * reply.
   */
  onEvent?: (roomId: number, event: RoomEvent) => void;
};

export type RouteResult = {
  message: Message;
  turns: TurnOutcome[];
  /** Everything the human needs to know that no member said. */
  notices: string[];
};

const DEFAULT_FAN_OUT = 3;

/** Turns taken in this room today, which the daily budget is measured against. */
function turnsToday(db: DatabaseSync, roomId: number): number {
  const today = new Date().toISOString().slice(0, 10);
  const row = db.prepare(
    'SELECT COUNT(*) AS n FROM turns WHERE room_id = ? AND created_at LIKE ?',
  ).get(roomId, `${today}%`) as { n: number };
  return row.n;
}

function requireRoom(db: DatabaseSync, roomId: number): Room {
  const room = listRooms(db).find(r => r.id === roomId);
  if (!room) throw new Error(`no room with id ${roomId}`);
  return room;
}

/** Who a wave of replies tagged, as members of this room. */
function nextWave(
  outcomes: TurnOutcome[],
  members: Member[],
  names: string[],
  notice: (text: string) => void,
): Member[] {
  const tagged: string[] = [];
  for (const outcome of outcomes) {
    if (!outcome.message) continue;
    // Both sources count: the metadata block is the contract, but a member
    // that tags inline in its prose and forgets the array still meant it.
    tagged.push(...(outcome.data?.mentions ?? []));
    tagged.push(...parseMentions(outcome.message.text, names));
  }
  const { resolved, unknown } = resolveMentions(tagged, members);
  for (const name of unknown) notice(`no member named ${name} in this room`);
  return resolved;
}

/**
 * Post a human message and run whatever it sets in motion.
 *
 * A human message starts a new round; nothing else does. Members speak only
 * when tagged, which is the system's primary cost control — spend tracks the
 * number of turns, so an ungated room is an unbounded bill. Cascades walk
 * outward one depth at a time and stop at the first budget refusal, and the
 * reason always reaches the human: a room that goes quiet because it ran out
 * of budget looks exactly like a room whose members had nothing to add.
 */
export async function postHumanMessage(
  db: DatabaseSync,
  input: { roomId: number; author: string; text: string; deps: Deps },
): Promise<RouteResult> {
  const { roomId, author, text, deps } = input;
  const limits = deps.limits ?? DEFAULT_LIMITS;
  const fanOut = Math.max(1, deps.fanOut ?? DEFAULT_FAN_OUT);

  const room = requireRoom(db, roomId);
  const members = roomMembers(db, roomId);
  const names = members.map(m => m.name);

  const notices: string[] = [];
  const turns: TurnOutcome[] = [];
  const emit = (event: RoomEvent): void => deps.onEvent?.(roomId, event);
  const notice = (noticeText: string): void => {
    notices.push(noticeText);
    emit({ type: 'notice', text: noticeText });
  };

  const message = appendMessage(db, { roomId, author, text });
  emit({ type: 'message', message });

  for (const name of unknownMentions(text, names)) {
    notice(`no member named ${name} in this room`);
  }

  const baseDaily = turnsToday(db, roomId);
  let reserved = 0;
  let round = newRound();
  let depth = 1;
  let wave = resolveMentions(parseMentions(text, names), members).resolved;

  while (wave.length > 0) {
    const admitted: Member[] = [];
    let refused = false;

    for (const member of wave) {
      const verdict = admitTurn(round, baseDaily + reserved, limits);
      if (!verdict.allow) {
        notice(verdict.reason!);
        refused = true;
        break;
      }
      if (verdict.warn) {
        notice(`approaching the round turn budget (${round.turns}/${limits.maxRoundTurns})`);
      }
      admitted.push(member);
      round = spend(round, depth);
      reserved++;
    }

    if (admitted.length === 0) break;

    const outcomes: TurnOutcome[] = [];
    for (let i = 0; i < admitted.length; i += fanOut) {
      const batch = admitted.slice(i, i + fanOut);
      outcomes.push(...await Promise.all(batch.map(member => runTurn(db, {
        room,
        member,
        instruction: `@${author} is talking to you in the room. Answer them.`,
        artifact: null,
        summary: null,
        engines: deps.engines,
        spawn: deps.spawn,
      }))));
    }
    turns.push(...outcomes);

    for (let i = 0; i < outcomes.length; i++) {
      const outcome = outcomes[i]!;
      const who = admitted[i]!.name;
      if (outcome.message) emit({ type: 'message', message: outcome.message });
      emit({
        type: 'turn', status: outcome.status, author: who, reason: outcome.reason,
      });
      // Name the member and say why. With three members answering at once,
      // "a turn failed" tells the human nothing they can act on, and the
      // process stderr is gone by the time they would ask.
      if (outcome.status === 'failed') {
        notice(`@${who} could not answer: ${outcome.reason ?? 'no reason given'}`);
      }
      if (outcome.status === 'unparsed') {
        notice(`@${who} replied without its metadata block, so nothing it tagged was followed`);
      }
    }

    if (refused) break;
    wave = nextWave(outcomes, members, names, notice);
    depth++;
  }

  return { message, turns, notices };
}
