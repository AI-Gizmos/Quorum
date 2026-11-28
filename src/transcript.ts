import type { DatabaseSync } from 'node:sqlite';

export type Message = {
  id: number;
  roomId: number;
  author: string;
  text: string;
  replyTo: number | null;
  createdAt: string;
};

type MessageRow = {
  id: number;
  room_id: number;
  author: string;
  text: string;
  reply_to: number | null;
  created_at: string;
};

/**
 * A member's messages render under its *current* friendly name.
 *
 * `author` is stored too, as a fallback for the human (who has no agent row)
 * and as a record of what was shown at the time. Keying the transcript on the
 * agent id is what makes a rename safe: without it, renaming a member orphans
 * its own history, so it gets replayed its own past words as though another
 * member had said them, at full token cost.
 *
 * An archived agent is the exception: its row is kept only so history can be
 * read, and its name is freed for re-use, so its past messages render under
 * the name they were written with rather than the freed-up spelling.
 */
const SELECT = `
  SELECT m.id, m.room_id,
         COALESCE(CASE WHEN a.archived_at IS NULL THEN a.name END, m.author) AS author,
         m.text, m.reply_to, m.created_at
    FROM messages m
    LEFT JOIN agents a ON a.id = m.agent_id`;

function toMessage(row: MessageRow): Message {
  return {
    id: row.id,
    roomId: row.room_id,
    author: row.author,
    text: row.text,
    replyTo: row.reply_to,
    createdAt: row.created_at,
  };
}

export function appendMessage(
  db: DatabaseSync,
  input: {
    roomId: number;
    author: string;
    text: string;
    replyTo?: number;
    /** Omitted for the human, who is not a registered agent. */
    agentId?: number;
  },
): Message {
  const createdAt = new Date().toISOString();
  const result = db.prepare(
    `INSERT INTO messages (room_id, author, agent_id, text, reply_to, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    input.roomId, input.author, input.agentId ?? null,
    input.text, input.replyTo ?? null, createdAt,
  );
  return {
    id: Number(result.lastInsertRowid),
    roomId: input.roomId,
    author: input.author,
    text: input.text,
    replyTo: input.replyTo ?? null,
    createdAt,
  };
}

/** Everything said in a room after `afterId`, oldest first. */
export function messagesAfter(db: DatabaseSync, roomId: number, afterId: number): Message[] {
  return (db.prepare(
    `${SELECT} WHERE m.room_id = ? AND m.id > ? ORDER BY m.id`,
  ).all(roomId, afterId) as MessageRow[]).map(toMessage);
}

/** The id of this member's most recent message, or 0 if it has not spoken. */
export function lastMessageIdByAgent(db: DatabaseSync, roomId: number, agentId: number): number {
  const row = db.prepare(
    'SELECT COALESCE(MAX(id), 0) AS last FROM messages WHERE room_id = ? AND agent_id = ?',
  ).get(roomId, agentId) as { last: number };
  return row.last;
}

/** The same, by literal author name. Used for the human, who has no agent id. */
export function lastMessageIdBy(db: DatabaseSync, roomId: number, author: string): number {
  const row = db.prepare(
    'SELECT COALESCE(MAX(id), 0) AS last FROM messages WHERE room_id = ? AND author = ?',
  ).get(roomId, author) as { last: number };
  return row.last;
}

/**
 * Is `id` a message in this room?
 *
 * Scoped to the room on purpose. A member supplies `replyTo` itself and can
 * claim any id it likes, so without this check a reply could be threaded
 * under a message in somebody else's room.
 */
export function messageExists(db: DatabaseSync, roomId: number, id: number): boolean {
  const row = db.prepare(
    'SELECT 1 AS found FROM messages WHERE room_id = ? AND id = ? LIMIT 1',
  ).get(roomId, id) as { found: number } | undefined;
  return row !== undefined;
}
