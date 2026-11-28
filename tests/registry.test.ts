import { test } from 'node:test';
import assert from 'node:assert';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from '../src/db.ts';
import { createRoom, roomMembers } from '../src/rooms.ts';
import { appendMessage, messagesAfter } from '../src/transcript.ts';
import {
  getAgent, importAgent, listAgents, removeAgent, renameAgent, setModel,
} from '../src/registry.ts';

function fresh(): DatabaseSync {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

test('an unnamed agent defaults to its model name, and collisions are rejected', () => {
  const db = fresh();
  const a = importAgent(db, { engine: 'codex', model: 'gpt-5-codex' });
  assert.equal(a.name, 'gpt-5-codex');
  const b = importAgent(db, { engine: 'claude', model: 'sonnet-5-5', name: 'Nadia' });
  assert.equal(b.name, 'Nadia');
  assert.throws(() => importAgent(db, { engine: 'claude', model: 'haiku-5-5', name: 'Nadia' }),
    /name already in use/);
});

test('a blank name falls back to the model name', () => {
  const db = fresh();
  assert.equal(importAgent(db, { engine: 'claude', model: 'sonnet-5-5', name: '   ' }).name,
    'sonnet-5-5');
});

test('renaming keeps the id stable', () => {
  const db = fresh();
  const a = importAgent(db, { engine: 'claude', model: 'sonnet-5-5', name: 'Nadia' });
  assert.equal(renameAgent(db, a.id, 'Ada').id, a.id);
});

test('renaming onto an existing name is rejected', () => {
  const db = fresh();
  importAgent(db, { engine: 'claude', model: 'sonnet-5-5', name: 'Nadia' });
  const b = importAgent(db, { engine: 'codex', model: 'gpt-5-codex', name: 'Ada' });
  assert.throws(() => renameAgent(db, b.id, 'Nadia'), /name already in use/);
});

test('listAgents returns every agent and getAgent returns null for a missing id', () => {
  const db = fresh();
  importAgent(db, { engine: 'codex', model: 'gpt-5-codex' });
  importAgent(db, { engine: 'claude', model: 'sonnet-5-5', name: 'Nadia', persona: 'Careful.' });
  assert.deepEqual(listAgents(db).map(a => a.name), ['gpt-5-codex', 'Nadia']);
  assert.equal(listAgents(db)[1]!.persona, 'Careful.');
  assert.equal(listAgents(db)[0]!.persona, null);
  assert.equal(getAgent(db, 999), null);
});

test('an agent that never spoke is removed outright', () => {
  const db = fresh();
  const a = importAgent(db, { engine: 'claude', model: 'haiku', name: 'Spare' });
  assert.equal(removeAgent(db, a.id).removed, 'deleted');
  assert.equal(getAgent(db, a.id), null);
  assert.deepEqual(listAgents(db).map(x => x.name), []);
});

test('an agent that has spoken is archived, so the record still reads', () => {
  const db = fresh();
  const a = importAgent(db, { engine: 'claude', model: 'haiku', name: 'Hazel' });
  const room = createRoom(db, { name: 'r', projectPath: process.cwd(), memberIds: [a.id] });
  appendMessage(db, { roomId: room.id, author: 'Hazel', text: 'said something', agentId: a.id });

  assert.equal(removeAgent(db, a.id).removed, 'archived');
  assert.deepEqual(listAgents(db).map(x => x.name), [], 'gone from the registry');
  assert.ok(getAgent(db, a.id), 'the row is kept so history can be read');
  assert.deepEqual(messagesAfter(db, room.id, 0).map(m => m.author), ['Hazel'],
    'past messages still read under the name they were written with');
});

test('removing an agent takes it out of every room, so it stops being routed', () => {
  const db = fresh();
  const a = importAgent(db, { engine: 'claude', model: 'haiku', name: 'Hazel' });
  const room = createRoom(db, { name: 'r', projectPath: process.cwd(), memberIds: [a.id] });
  appendMessage(db, { roomId: room.id, author: 'Hazel', text: 'hi', agentId: a.id });
  removeAgent(db, a.id);
  assert.deepEqual(roomMembers(db, room.id), []);
});

test('an archived name can be used again', () => {
  const db = fresh();
  const a = importAgent(db, { engine: 'claude', model: 'haiku', name: 'Hazel' });
  const room = createRoom(db, { name: 'r', projectPath: process.cwd(), memberIds: [a.id] });
  appendMessage(db, { roomId: room.id, author: 'Hazel', text: 'hi', agentId: a.id });
  removeAgent(db, a.id);
  const again = importAgent(db, { engine: 'claude', model: 'sonnet', name: 'Hazel' });
  assert.notEqual(again.id, a.id);
});

test('removing an agent that is not there says so', () => {
  assert.throws(() => removeAgent(fresh(), 999), /no agent with id 999/);
});

test('a member model can be repinned without losing who it is or what it said', () => {
  const db = fresh();
  const agent = importAgent(db, { engine: 'claude', model: 'Sonnet 5.5', name: 'Claudeus' });
  const room = createRoom(db, { name: 'r', projectPath: process.cwd(), memberIds: [agent.id] });
  appendMessage(db, { roomId: room.id, author: 'Claudeus', agentId: agent.id, text: 'hello' });

  const fixed = setModel(db, agent.id, '  sonnet  ');
  assert.equal(fixed.model, 'sonnet', 'stored trimmed, the way it reaches the CLI');
  assert.equal(fixed.name, 'Claudeus');
  assert.equal(getAgent(db, agent.id)!.model, 'sonnet');
  assert.equal(messagesAfter(db, room.id, 0).length, 1, 'its history survives');
  assert.equal(roomMembers(db, room.id)[0]!.model, 'sonnet', 'and its rooms get the new model');
});

test('a model cannot be blanked, and an unknown agent is named in the error', () => {
  const db = fresh();
  const agent = importAgent(db, { engine: 'claude', model: 'sonnet' });
  assert.throws(() => setModel(db, agent.id, '   '), /model cannot be blank/);
  assert.throws(() => setModel(db, 9999, 'sonnet'), /no agent with id 9999/);
});
