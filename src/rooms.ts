import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Engine } from './registry.ts';

export type Room = {
  id: number;
  name: string;
  projectPath: string;
};

/**
 * A registered agent as it appears inside one room. Carries everything an
 * engine adapter and a prompt need, so a turn never has to look an agent up.
 */
export type Member = {
  agentId: number;
  name: string;
  engine: Engine;
  model: string;
  persona: string | null;
  role: string;
};

type RoomRow = { id: number; name: string; project_path: string };

type MemberRow = {
  agent_id: number;
  name: string;
  engine: string;
  model: string;
  persona: string | null;
  role: string;
};

function toRoom(row: RoomRow): Room {
  return { id: row.id, name: row.name, projectPath: row.project_path };
}

/**
 * Resolve a room's project folder, refusing anything that is not a directory.
 *
 * `~` is expanded first. People type and paste `~/code/thing` because every
 * shell accepts it; `path.resolve` does not, and turns it into a literal `~`
 * directory under the server's own working folder — so the room fails with
 * "does not exist" naming a path the human never typed.
 */
function resolveProjectPath(input: string): string {
  const trimmed = input.trim();
  if (trimmed === '') throw new Error('give the room a project folder');
  const expanded = trimmed === '~' || trimmed.startsWith('~/')
    ? path.join(os.homedir(), trimmed.slice(1))
    : trimmed;
  const resolved = path.resolve(expanded);
  let stats: fs.Stats;
  try {
    stats = fs.statSync(resolved);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') {
      throw new Error(`project path does not exist: ${resolved}`);
    }
    throw error;
  }
  if (!stats.isDirectory()) {
    throw new Error(`project path is not a directory: ${resolved}`);
  }
  return resolved;
}

/**
 * Create a room over a project folder with the given members.
 *
 * "Select All" is the caller passing every id from `listAgents`; there is no
 * separate concept for it here. The room and its membership rows go in as one
 * transaction, so an unknown member id leaves no half-built room behind.
 */
export function createRoom(
  db: DatabaseSync,
  input: { name: string; projectPath: string; memberIds: number[] },
): Room {
  const projectPath = resolveProjectPath(input.projectPath);
  db.exec('BEGIN');
  try {
    const result = db.prepare(
      'INSERT INTO rooms (name, project_path, created_at) VALUES (?, ?, ?)',
    ).run(input.name, projectPath, new Date().toISOString());
    const roomId = Number(result.lastInsertRowid);
    const addMember = db.prepare(
      "INSERT INTO room_members (room_id, agent_id, role) VALUES (?, ?, 'member')",
    );
    for (const agentId of input.memberIds) addMember.run(roomId, agentId);
    db.exec('COMMIT');
    return { id: roomId, name: input.name, projectPath };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function listRooms(db: DatabaseSync): Room[] {
  return (db.prepare(
    'SELECT id, name, project_path FROM rooms ORDER BY id',
  ).all() as RoomRow[]).map(toRoom);
}

export function roomMembers(db: DatabaseSync, roomId: number): Member[] {
  const rows = db.prepare(
    `SELECT m.agent_id, a.name, a.engine, a.model, a.persona, m.role
       FROM room_members m
       JOIN agents a ON a.id = m.agent_id
      WHERE m.room_id = ?
      ORDER BY m.agent_id`,
  ).all(roomId) as MemberRow[];
  return rows.map(row => ({
    agentId: row.agent_id,
    name: row.name,
    engine: row.engine as Engine,
    model: row.model,
    persona: row.persona,
    role: row.role,
  }));
}
