import { test } from 'node:test';
import assert from 'node:assert';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from '../src/db.ts';
import { importAgent, listAgents, renameAgent, getAgent } from '../src/registry.ts';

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
