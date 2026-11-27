import { test } from 'node:test';
import assert from 'node:assert';
import { openDb, migrate } from '../src/db.ts';

test('migrate creates every table and is idempotent', () => {
  const db = openDb(':memory:');
  migrate(db);
  migrate(db);
  const names = db.prepare(
    "select name from sqlite_master where type='table' order by name"
  ).all().map((r: any) => r.name);
  for (const t of ['agents', 'messages', 'room_members', 'rooms', 'turns']) {
    assert.ok(names.includes(t), `missing table ${t}`);
  }
});
