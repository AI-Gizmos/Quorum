import { DatabaseSync } from 'node:sqlite';

/** Every table Quorum owns, as CREATE TABLE IF NOT EXISTS statements. */
const SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS agents (
     id INTEGER PRIMARY KEY,
     name TEXT UNIQUE NOT NULL,
     engine TEXT NOT NULL,
     model TEXT NOT NULL,
     persona TEXT,
     created_at TEXT NOT NULL,
     archived_at TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS rooms (
     id INTEGER PRIMARY KEY,
     name TEXT NOT NULL,
     project_path TEXT NOT NULL,
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS room_members (
     room_id INTEGER NOT NULL REFERENCES rooms(id),
     agent_id INTEGER NOT NULL REFERENCES agents(id),
     role TEXT NOT NULL DEFAULT 'member',
     PRIMARY KEY (room_id, agent_id)
   )`,
  `CREATE TABLE IF NOT EXISTS messages (
     id INTEGER PRIMARY KEY,
     room_id INTEGER NOT NULL REFERENCES rooms(id),
     author TEXT NOT NULL,
     agent_id INTEGER REFERENCES agents(id),
     text TEXT NOT NULL,
     reply_to INTEGER,
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS turns (
     id INTEGER PRIMARY KEY,
     room_id INTEGER NOT NULL,
     agent_id INTEGER,
     message_id INTEGER,
     total_input INTEGER,
     uncached_input INTEGER,
     output INTEGER,
     ms INTEGER,
     status TEXT NOT NULL,
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS worktrees (
     room_id INTEGER NOT NULL REFERENCES rooms(id),
     agent_id INTEGER NOT NULL REFERENCES agents(id),
     path TEXT NOT NULL,
     branch TEXT NOT NULL,
     created_at TEXT NOT NULL,
     PRIMARY KEY (room_id, agent_id)
   )`,
  `CREATE TABLE IF NOT EXISTS artifacts (
     id INTEGER PRIMARY KEY,
     room_id INTEGER NOT NULL REFERENCES rooms(id),
     title TEXT NOT NULL,
     proposer_agent_id INTEGER REFERENCES agents(id),
     git_ref TEXT,
     branch TEXT,
     diff TEXT NOT NULL,
     state TEXT NOT NULL,
     cycles INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS polls (
     id INTEGER PRIMARY KEY,
     room_id INTEGER NOT NULL REFERENCES rooms(id),
     artifact_id INTEGER REFERENCES artifacts(id),
     question TEXT NOT NULL,
     options TEXT NOT NULL,
     cycle INTEGER NOT NULL DEFAULT 0,
     state TEXT NOT NULL,
     outcome TEXT,
     human_choice TEXT,
     human_reason TEXT,
     closed_at TEXT,
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS votes (
     id INTEGER PRIMARY KEY,
     poll_id INTEGER NOT NULL REFERENCES polls(id),
     agent_id INTEGER REFERENCES agents(id),
     voter TEXT NOT NULL,
     model TEXT NOT NULL,
     choice TEXT NOT NULL,
     reasoning TEXT NOT NULL,
     created_at TEXT NOT NULL
   )`,
];

/** Open a Quorum database. Pass ':memory:' for a throwaway one. */
export function openDb(file: string): DatabaseSync {
  return new DatabaseSync(file);
}

/**
 * Create every table if it is missing. Safe to call repeatedly.
 *
 * The foreign-key pragma is set before the transaction opens: SQLite
 * silently ignores a change to `foreign_keys` while a transaction is in
 * flight, so setting it inside BEGIN would leave constraints off.
 */
/**
 * Columns added after the first release, as `ALTER TABLE` for databases that
 * already exist. `CREATE TABLE IF NOT EXISTS` does nothing to a table that is
 * already there, so a new column needs this too.
 */
const ADDED_COLUMNS: readonly { table: string; column: string; type: string }[] = [
  { table: 'agents', column: 'archived_at', type: 'TEXT' },
];

export function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('BEGIN');
  try {
    for (const statement of SCHEMA) db.exec(statement);
    for (const { table, column, type } of ADDED_COLUMNS) {
      const existing = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!existing.some(row => row.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
