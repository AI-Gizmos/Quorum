import { test } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from '../src/db.ts';
import { importAgent } from '../src/registry.ts';
import { createRoom, listRooms, roomMembers } from '../src/rooms.ts';

function fresh(): DatabaseSync {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

test('createRoom resolves the project path and attaches members', () => {
  const db = fresh();
  const a = importAgent(db, { engine: 'codex', model: 'gpt-5-codex' });
  const room = createRoom(db, { name: 'keysmith', projectPath: process.cwd(), memberIds: [a.id] });
  assert.ok(path.isAbsolute(room.projectPath));
  assert.deepEqual(roomMembers(db, room.id).map(m => m.name), ['gpt-5-codex']);
});

// Review Focus 5
test('createRoom rejects a missing path and a path that is not a directory', () => {
  const db = fresh();
  assert.throws(() => createRoom(db, { name: 'x', projectPath: '/nope/nowhere', memberIds: [] }),
    /project path does not exist/);
  const file = path.join(process.cwd(), 'package.json');
  assert.throws(() => createRoom(db, { name: 'x', projectPath: file, memberIds: [] }),
    /not a directory/);
});

test('a member carries the engine, model and persona the adapter needs', () => {
  const db = fresh();
  const a = importAgent(db, {
    engine: 'claude', model: 'sonnet-5-5', name: 'Nadia', persona: 'Careful.',
  });
  const room = createRoom(db, { name: 'r', projectPath: process.cwd(), memberIds: [a.id] });
  assert.deepEqual(roomMembers(db, room.id), [{
    agentId: a.id, name: 'Nadia', engine: 'claude', model: 'sonnet-5-5',
    persona: 'Careful.', role: 'member',
  }]);
});

test('a room with an unknown member id is not created at all', () => {
  const db = fresh();
  assert.throws(() => createRoom(db, { name: 'r', projectPath: process.cwd(), memberIds: [42] }));
  assert.deepEqual(listRooms(db), []);
});

test('listRooms returns every room', () => {
  const db = fresh();
  createRoom(db, { name: 'one', projectPath: process.cwd(), memberIds: [] });
  createRoom(db, { name: 'two', projectPath: process.cwd(), memberIds: [] });
  assert.deepEqual(listRooms(db).map(r => r.name), ['one', 'two']);
});
