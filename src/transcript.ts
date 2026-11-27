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

const SELECT = 'SELECT id, room_id, author, text, reply_to, created_at FROM messages';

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

/** The author is a friendly name for a member, or the human's own name. */
export function appendMessage(
  db: DatabaseSync,
  input: { roomId: number; author: string; text: string; replyTo?: number },
): Message {
  const createdAt = new Date().toISOString();
  const result = db.prepare(
    `INSERT INTO messages (room_id, author, text, reply_to, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(input.roomId, input.author, input.text, input.replyTo ?? null, createdAt);
  return {
    id: Number(result.lastInsertRowid),
    roomId: input.roomId,
    author: input.author,
    text: input.text,
    replyTo: input.replyTo ?? null,
    createdAt,
  };
}

/**
 * Everything said in a room after `afterId`, oldest first. Paired with
 * `lastMessageIdBy` this is what a member has not yet seen — the whole of the
 * shared conversation that travels in its next prompt.
 */
export function messagesAfter(db: DatabaseSync, roomId: number, afterId: number): Message[] {
  return (db.prepare(
    `${SELECT} WHERE room_id = ? AND id > ? ORDER BY id`,
  ).all(roomId, afterId) as MessageRow[]).map(toMessage);
}

/** The id of this author's most recent message in this room, or 0 if silent. */
export function lastMessageIdBy(db: DatabaseSync, roomId: number, author: string): number {
  const row = db.prepare(
    'SELECT COALESCE(MAX(id), 0) AS last FROM messages WHERE room_id = ? AND author = ?',
  ).get(roomId, author) as { last: number };
  return row.last;
}
