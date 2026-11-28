import type { DatabaseSync } from 'node:sqlite';

/** Which CLI drives a member. The adapter interface is `EngineAdapter`. */
export type Engine = 'claude' | 'codex';

export type Agent = {
  id: number;
  name: string;
  engine: Engine;
  model: string;
  persona: string | null;
};

type AgentRow = {
  id: number;
  name: string;
  engine: string;
  model: string;
  persona: string | null;
};

const SELECT = 'SELECT id, name, engine, model, persona FROM agents';

function toAgent(row: AgentRow): Agent {
  return {
    id: row.id,
    name: row.name,
    engine: row.engine as Engine,
    model: row.model,
    persona: row.persona,
  };
}

/** A UNIQUE violation on the friendly name, as opposed to any other failure. */
function isNameCollision(error: unknown): boolean {
  return error instanceof Error
    && /UNIQUE constraint failed: agents\.name/i.test(error.message);
}

/** Blank, whitespace-only and absent names all fall back to the model name. */
function chosenName(name: string | undefined, model: string): string {
  const trimmed = (name ?? '').trim();
  return trimmed === '' ? model : trimmed;
}

export function importAgent(
  db: DatabaseSync,
  input: { engine: Engine; model: string; name?: string; persona?: string },
): Agent {
  const name = chosenName(input.name, input.model);
  const persona = (input.persona ?? '').trim() || null;
  try {
    const result = db.prepare(
      `INSERT INTO agents (name, engine, model, persona, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(name, input.engine, input.model, persona, new Date().toISOString());
    return getAgent(db, Number(result.lastInsertRowid))!;
  } catch (error) {
    if (isNameCollision(error)) throw new Error(`name already in use: ${name}`);
    throw error;
  }
}

/**
 * The registry as the human sees it: archived agents are left out.
 *
 * `getAgent` still returns them, because the transcript and the decision
 * record resolve names through it — removing a member must not make its past
 * words and votes anonymous.
 */
export function listAgents(db: DatabaseSync): Agent[] {
  return (db.prepare(`${SELECT} WHERE archived_at IS NULL ORDER BY id`)
    .all() as AgentRow[]).map(toAgent);
}

/** Has this agent said or voted anything that the record has to keep? */
function hasHistory(db: DatabaseSync, id: number): boolean {
  const row = db.prepare(
    `SELECT (
       (SELECT COUNT(*) FROM messages WHERE agent_id = ?)
       + (SELECT COUNT(*) FROM votes WHERE agent_id = ?)
     ) AS n`,
  ).get(id, id) as { n: number };
  return row.n > 0;
}

/**
 * Take an agent out of the registry.
 *
 * One that never spoke is deleted outright. One that did is archived
 * instead: its messages and its votes name it, and a decision record that
 * forgets who cast a vote is not a record. Either way it leaves every room,
 * so it stops being routed turns, and its name frees up again.
 */
export function removeAgent(db: DatabaseSync, id: number): { removed: 'deleted' | 'archived' } {
  if (!getAgent(db, id)) throw new Error(`no agent with id ${id}`);
  const keep = hasHistory(db, id);

  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM room_members WHERE agent_id = ?').run(id);
    db.prepare('DELETE FROM worktrees WHERE agent_id = ?').run(id);
    if (keep) {
      // The name is freed so it can be imported again, while the row stays
      // for history. The suffix is never shown: `getAgent` is only used to
      // resolve a name that history already recorded.
      db.prepare('UPDATE agents SET archived_at = ?, name = ? WHERE id = ?')
        .run(new Date().toISOString(), `${getAgent(db, id)!.name}#${id}`, id);
    } else {
      db.prepare('DELETE FROM agents WHERE id = ?').run(id);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { removed: keep ? 'archived' : 'deleted' };
}

export function getAgent(db: DatabaseSync, id: number): Agent | null {
  const row = db.prepare(`${SELECT} WHERE id = ?`).get(id) as AgentRow | undefined;
  return row ? toAgent(row) : null;
}

/**
 * Change a member's friendly name, keeping its id. Votes in the decision
 * record reference the id, so a rename never orphans history.
 */
/**
 * Pin a member to a different model.
 *
 * In place rather than remove-and-reimport: the transcript and the decision
 * record resolve an author through this row, and the model a vote was cast
 * under is frozen on the vote itself, so repinning cannot rewrite history.
 * A member that was imported with a model its CLI refuses is otherwise
 * unusable forever.
 */
export function setModel(db: DatabaseSync, id: number, model: string): Agent {
  const next = model.trim();
  if (next === '') throw new Error('a model cannot be blank');
  if (!getAgent(db, id)) throw new Error(`no agent with id ${id}`);
  db.prepare('UPDATE agents SET model = ? WHERE id = ?').run(next, id);
  return getAgent(db, id)!;
}

export function renameAgent(db: DatabaseSync, id: number, name: string): Agent {
  const next = name.trim();
  if (next === '') throw new Error('a friendly name cannot be blank');
  if (!getAgent(db, id)) throw new Error(`no agent with id ${id}`);
  try {
    db.prepare('UPDATE agents SET name = ? WHERE id = ?').run(next, id);
  } catch (error) {
    if (isNameCollision(error)) throw new Error(`name already in use: ${next}`);
    throw error;
  }
  return getAgent(db, id)!;
}
