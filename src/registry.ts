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

export function listAgents(db: DatabaseSync): Agent[] {
  return (db.prepare(`${SELECT} ORDER BY id`).all() as AgentRow[]).map(toAgent);
}

export function getAgent(db: DatabaseSync, id: number): Agent | null {
  const row = db.prepare(`${SELECT} WHERE id = ?`).get(id) as AgentRow | undefined;
  return row ? toAgent(row) : null;
}

/**
 * Change a member's friendly name, keeping its id. Votes in the decision
 * record reference the id, so a rename never orphans history.
 */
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
