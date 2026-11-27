// The spec requires that renaming a member either rewrites historical
// references or keeps the old name resolvable. Quorum rewrites: messages
// carry the agent id and render the member's current name.
import { test } from 'node:test';
import assert from 'node:assert';
import { openDb, migrate } from '../src/db.ts';
import { importAgent, renameAgent } from '../src/registry.ts';
import { createRoom } from '../src/rooms.ts';
import { appendMessage, messagesAfter, lastMessageIdByAgent } from '../src/transcript.ts';

function fresh() {
  const db = openDb(':memory:');
  migrate(db);
  const agent = importAgent(db, { engine: 'codex', model: 'm', name: 'Nadia' });
  const room = createRoom(db, { name: 'r', projectPath: process.cwd(), memberIds: [agent.id] });
  return { db, agent, room };
}

test('a renamed member own past messages render under the new name', () => {
  const { db, agent, room } = fresh();
  appendMessage(db, { roomId: room.id, author: 'Nadia', agentId: agent.id, text: 'entropy is fine' });
  renameAgent(db, agent.id, 'Ada');
  assert.deepEqual(messagesAfter(db, room.id, 0).map(m => m.author), ['Ada']);
});

test('a renamed member still knows what it has already seen', () => {
  const { db, agent, room } = fresh();
  appendMessage(db, { roomId: room.id, author: 'dillan', text: 'one' });
  const mine = appendMessage(db, {
    roomId: room.id, author: 'Nadia', agentId: agent.id, text: 'two',
  });
  appendMessage(db, { roomId: room.id, author: 'dillan', text: 'three' });
  renameAgent(db, agent.id, 'Ada');

  // Before the fix this returned 0, so the member was replayed the entire
  // room -- including its own words, attributed to someone else.
  assert.equal(lastMessageIdByAgent(db, room.id, agent.id), mine.id);
  assert.deepEqual(messagesAfter(db, room.id, mine.id).map(m => m.text), ['three']);
});

test('a human message has no agent and keeps its literal author', () => {
  const { db, agent, room } = fresh();
  appendMessage(db, { roomId: room.id, author: 'dillan', text: 'hello' });
  renameAgent(db, agent.id, 'Ada');
  assert.deepEqual(messagesAfter(db, room.id, 0).map(m => m.author), ['dillan']);
});
