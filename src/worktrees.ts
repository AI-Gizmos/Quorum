import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { GitFn } from './git.ts';
import { assertRepo, currentBranch, git, nodeGit } from './git.ts';
import type { Member, Room } from './rooms.ts';

/**
 * One git worktree per member per room.
 *
 * This is what makes parallel writing turns safe without a locking
 * subsystem: two members editing at once touch different directories and
 * cannot trample each other, so the only serialised step in the whole system
 * is merging an approved change into the integration tree.
 *
 * A member's worktree is a *full* checkout, not a sandbox folder it is
 * confined to. It has to be: if a member could only write inside its own
 * slice of the tree, two members could never propose competing changes to
 * the same file, and reviewing one codebase is the primary use case.
 */

export type Worktree = {
  roomId: number;
  agentId: number;
  path: string;
  branch: string;
};

type WorktreeRow = {
  room_id: number;
  agent_id: number;
  path: string;
  branch: string;
};

/** Where a room keeps everything Quorum owns inside the project folder. */
const QUORUM_DIR = '.quorum';
const WORKTREES_DIR = path.join(QUORUM_DIR, 'worktrees');

function toWorktree(row: WorktreeRow): Worktree {
  return {
    roomId: row.room_id,
    agentId: row.agent_id,
    path: row.path,
    branch: row.branch,
  };
}

/**
 * A friendly name reduced to something both a path and a git branch accept.
 *
 * Friendly names are the human's to choose, and the spec's own examples
 * include spaces, punctuation and non-ASCII characters. Git additionally
 * rejects `..`, a leading `-` or `.`, and a `.lock` suffix in a branch
 * component, and `../` in a name would otherwise escape the project folder
 * entirely. Everything outside `[a-z0-9]` therefore becomes a dash.
 */
export function slugFor(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug === '' ? 'member' : slug;
}

/**
 * Keep Quorum's checkouts out of the human's own repository.
 *
 * `.git/info/exclude` rather than the project's `.gitignore`: the ignore
 * file is the human's tracked content, and a tool that edits it has made a
 * commit on their behalf in a repository it was only asked to review.
 *
 * The path comes from git, not from joining `.git`: in a linked worktree
 * `.git` is a *file* pointing elsewhere, and joining it blindly fails with a
 * raw `ENOTDIR` — which a human cannot act on, and which this project's own
 * conventions make likely, since they recommend working in a worktree.
 */
async function excludeQuorumDir(projectPath: string, run: GitFn): Promise<void> {
  const relative = await git(projectPath, ['rev-parse', '--git-path', 'info/exclude'], run);
  const file = path.resolve(projectPath, relative);
  const line = `${QUORUM_DIR}/`;
  let existing = '';
  try {
    existing = fs.readFileSync(file, 'utf8');
  } catch {
    // A fresh repository may have no info/exclude yet.
  }
  if (existing.split('\n').some(entry => entry.trim() === line)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${existing.endsWith('\n') || existing === '' ? '' : '\n'}${line}\n`);
}

/**
 * The first slug not already taken in this *project folder*.
 *
 * Scoped to the folder rather than the room, because the branch and the
 * directory live in the repository: two rooms over one repository, each with
 * a member whose name slugs the same, would otherwise collide on
 * `quorum/<slug>` and git would refuse the second checkout outright.
 */
function freeSlug(db: DatabaseSync, room: Room, member: Member): string {
  const rows = db.prepare(
    `SELECT w.path FROM worktrees w
       JOIN rooms r ON r.id = w.room_id
      WHERE r.project_path = ?`,
  ).all(room.projectPath) as { path: string }[];
  const taken = new Set(rows.map(row => path.basename(row.path)));

  const base = slugFor(member.name);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function getWorktree(db: DatabaseSync, roomId: number, agentId: number): Worktree | null {
  const row = db.prepare(
    'SELECT room_id, agent_id, path, branch FROM worktrees WHERE room_id = ? AND agent_id = ?',
  ).get(roomId, agentId) as WorktreeRow | undefined;
  return row ? toWorktree(row) : null;
}

export function listWorktrees(db: DatabaseSync, roomId: number): Worktree[] {
  return (db.prepare(
    'SELECT room_id, agent_id, path, branch FROM worktrees WHERE room_id = ? ORDER BY agent_id',
  ).all(roomId) as WorktreeRow[]).map(toWorktree);
}

/**
 * The member's checkout, making it if it is not there.
 *
 * Keyed on the agent id, not the current friendly name. The spec requires a
 * rename to leave history resolvable; a path derived from the live name would
 * also strand a checkout — possibly with uncommitted work in it — every time
 * the human relabels a member.
 */
export async function ensureWorktree(
  db: DatabaseSync,
  input: { room: Room; member: Member; git?: GitFn },
): Promise<Worktree> {
  const run = input.git ?? nodeGit;
  const { room, member } = input;

  const existing = getWorktree(db, room.id, member.agentId);
  if (existing && fs.existsSync(existing.path)) return existing;

  await assertRepo(room.projectPath, run);
  await excludeQuorumDir(room.projectPath, run);
  fs.mkdirSync(path.join(room.projectPath, WORKTREES_DIR), { recursive: true });

  // A row whose directory has gone — the human deleted it, or a clean wiped
  // it — leaves git's own administrative record behind, and the re-add fails
  // on it until it is pruned.
  if (existing) await git(room.projectPath, ['worktree', 'prune'], run);

  const slug = existing ? path.basename(existing.path) : freeSlug(db, room, member);
  const target = existing?.path ?? path.join(room.projectPath, WORKTREES_DIR, slug);
  const branch = existing?.branch ?? `quorum/${slug}`;
  const integration = await currentBranch(room.projectPath, run);

  // -B so a re-add resets the branch rather than failing on an existing one.
  await git(room.projectPath, ['worktree', 'add', '-B', branch, target, integration], run);

  // Inserted only after git succeeded: a row pointing at a checkout that was
  // never made is worse than no row, because every later call trusts it.
  db.prepare(
    `INSERT INTO worktrees (room_id, agent_id, path, branch, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (room_id, agent_id) DO UPDATE SET path = excluded.path, branch = excluded.branch`,
  ).run(room.id, member.agentId, target, branch, new Date().toISOString());

  return { roomId: room.id, agentId: member.agentId, path: target, branch };
}

/**
 * Move a merged member's branch up to the integration head.
 *
 * Its commits are already in the integration branch, so the branch is moved
 * rather than the checkout thrown away and remade: a full checkout costs
 * real time on a large repository, and the member has nothing to lose here.
 */
export async function refreshWorktree(
  db: DatabaseSync,
  input: { room: Room; worktree: Worktree; git?: GitFn },
): Promise<void> {
  const run = input.git ?? nodeGit;
  const integration = await currentBranch(input.room.projectPath, run);
  await git(input.worktree.path, ['reset', '--hard', integration], run);
}

/**
 * Abandon a member's work: the checkout, the branch and the row.
 *
 * Tolerant of each piece already being gone, so a half-removed state can be
 * finished rather than becoming permanent.
 */
export async function removeWorktree(
  db: DatabaseSync,
  input: { room: Room; agentId: number; git?: GitFn },
): Promise<void> {
  const run = input.git ?? nodeGit;
  const worktree = getWorktree(db, input.room.id, input.agentId);
  if (!worktree) return;

  for (const args of [
    ['worktree', 'remove', '--force', worktree.path],
    ['worktree', 'prune'],
    ['branch', '-D', worktree.branch],
  ]) {
    try {
      await git(input.room.projectPath, args, run);
    } catch {
      // Already gone. The row going away is what matters.
    }
  }
  db.prepare('DELETE FROM worktrees WHERE room_id = ? AND agent_id = ?')
    .run(input.room.id, input.agentId);
}
