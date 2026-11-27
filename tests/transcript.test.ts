import { test } from 'node:test';
import assert from 'node:assert';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from '../src/db.ts';
import { createRoom, type Room } from '../src/rooms.ts';
import {
  appendMessage, lastMessageIdBy, messageExists, messagesAfter,
} from '../src/transcript.ts';

function fresh(): DatabaseSync {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

function room(db: DatabaseSync): Room {
  return createRoom(db, { name: 'r', projectPath: process.cwd(), memberIds: [] });
}

test('messagesAfter returns only what a member has not seen, in order', () => {
  const db = fresh();
  const r = room(db);
  appendMessage(db, { roomId: r.id, author: 'dillan', text: 'one' });
  const mine = appendMessage(db, { roomId: r.id, author: 'Nadia', text: 'two' });
  appendMessage(db, { roomId: r.id, author: 'dillan', text: 'three' });
  assert.equal(lastMessageIdBy(db, r.id, 'Nadia'), mine.id);
  assert.deepEqual(messagesAfter(db, r.id, mine.id).map(m => m.text), ['three']);
});

test('lastMessageIdBy is 0 for an author who has not spoken', () => {
  const db = fresh();
  assert.equal(lastMessageIdBy(db, room(db).id, 'Ada'), 0);
});

test('a message carries its reply target, or null', () => {
  const db = fresh();
  const r = room(db);
  const first = appendMessage(db, { roomId: r.id, author: 'dillan', text: 'one' });
  assert.equal(first.replyTo, null);
  const answer = appendMessage(db, {
    roomId: r.id, author: 'Nadia', text: 'two', replyTo: first.id,
  });
  assert.equal(answer.replyTo, first.id);
  assert.ok(answer.createdAt.endsWith('Z'));
});

test('rooms do not see each other messages', () => {
  const db = fresh();
  const a = room(db);
  const b = room(db);
  appendMessage(db, { roomId: a.id, author: 'dillan', text: 'in a' });
  appendMessage(db, { roomId: b.id, author: 'dillan', text: 'in b' });
  assert.deepEqual(messagesAfter(db, a.id, 0).map(m => m.text), ['in a']);
  assert.equal(lastMessageIdBy(db, b.id, 'dillan'),
    messagesAfter(db, b.id, 0)[0]!.id);
});

test('messageExists is scoped to the room and false for an invented id', () => {
  const db = fresh();
  const a = room(db);
  const b = room(db);
  const mine = appendMessage(db, { roomId: a.id, author: 'dillan', text: 'one' });
  assert.equal(messageExists(db, a.id, mine.id), true);
  assert.equal(messageExists(db, b.id, mine.id), false);
  assert.equal(messageExists(db, a.id, 999999), false);
});
