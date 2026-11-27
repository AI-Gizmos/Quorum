import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from '../src/db.ts';
import { importAgent, renameAgent } from '../src/registry.ts';
import { createRoom, roomMembers } from '../src/rooms.ts';
import type { Room } from '../src/rooms.ts';
import type { GitFn, GitResult } from '../src/git.ts';
import { ensureWorktree, getWorktree, listWorktrees, slugFor } from '../src/worktrees.ts';

const OK: GitResult = { stdout: '', stderr: '', code: 0 };

/**
 * A git that satisfies `assertRepo` and `currentBranch`, accepts every other
 * command, and — like the real thing — creates the directory a `worktree
 * add` names. Without that last part the idempotent path can never be
 * reached, because `ensureWorktree` re-makes a checkout whose folder is gone.
 */
function fakeGit(): GitFn & { calls: string[][] } {
  const calls: string[][] = [];
  const run = (async (_cwd: string, args: string[]) => {
    calls.push(args);
    if (args[0] === 'rev-parse' && args.includes('--abbrev-ref')) {
      return { stdout: 'main\n', stderr: '', code: 0 };
    }
    if (args[0] === 'rev-parse') return { stdout: 'true\n', stderr: '', code: 0 };
    if (args[0] === 'worktree' && args[1] === 'add') {
      fs.mkdirSync(args[4]!, { recursive: true });
    }
    return OK;
  }) as GitFn & { calls: string[][] };
  run.calls = calls;
  return run;
}

/** A git that fails everything, to prove a call was not made. */
const failingGit: GitFn = async () => ({ stdout: '', stderr: 'fatal: nope', code: 128 });

function fresh(): DatabaseSync {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

/**
 * A throwaway project folder. Never the real checkout: `ensureWorktree`
 * writes to `<project>/.git/info/exclude` and makes directories there, and a
 * unit test has no business doing either to the repository it runs in.
 */
function projectDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-wt-unit-'));
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  return dir;
}

function roomWith(db: DatabaseSync, names: string[]): Room {
  const ids = names.map((name, i) =>
    importAgent(db, { engine: 'codex', model: `m${i}`, name }).id);
  return createRoom(db, { name: 'r', projectPath: projectDir(), memberIds: ids });
}

// Review Focus 3
test('slugFor survives names that are not legal path or branch components', () => {
  assert.equal(slugFor('Ada Lovelace'), 'ada-lovelace');
  assert.equal(slugFor('Dr. Grim'), 'dr-grim');
  assert.equal(slugFor('../../etc/passwd'), 'etc-passwd');
  assert.equal(slugFor('feature.lock'), 'feature-lock');
  assert.equal(slugFor('Ωmega 🙂'), 'mega');
  assert.equal(slugFor('—'), 'member');
  assert.ok(!slugFor('a..b').includes('..'));
  assert.ok(!slugFor('-leading-').startsWith('-'));
});

// Review Focus 3
test('two names that reduce to the same slug get different directories', async () => {
  const db = fresh();
  const room = roomWith(db, ['Ada Lovelace', 'ada lovelace']);
  const [first, second] = roomMembers(db, room.id);
  const git = fakeGit();
  const a = await ensureWorktree(db, { room, member: first!, git });
  const b = await ensureWorktree(db, { room, member: second!, git });
  assert.notEqual(a.path, b.path);
  assert.notEqual(a.branch, b.branch);
  assert.equal(listWorktrees(db, room.id).length, 2);
});

test('ensureWorktree records the path and branch, and getWorktree reads them back', async () => {
  const db = fresh();
  const room = roomWith(db, ['Nadia']);
  const member = roomMembers(db, room.id)[0]!;
  const wt = await ensureWorktree(db, { room, member, git: fakeGit() });
  assert.equal(wt.branch, 'quorum/nadia');
  assert.equal(wt.path, path.join(room.projectPath, '.quorum', 'worktrees', 'nadia'));
  assert.deepEqual(getWorktree(db, room.id, member.agentId), wt);
});

test('ensureWorktree is idempotent and never re-adds an existing checkout', async () => {
  const db = fresh();
  const room = roomWith(db, ['Nadia']);
  const member = roomMembers(db, room.id)[0]!;
  const git = fakeGit();
  const first = await ensureWorktree(db, { room, member, git });
  const before = git.calls.length;
  const again = await ensureWorktree(db, { room, member, git: failingGit });
  assert.deepEqual(again, first);
  assert.equal(git.calls.length, before, 'no further git calls');
});

test('a renamed member keeps the worktree it already has', async () => {
  const db = fresh();
  const room = roomWith(db, ['Nadia']);
  const member = roomMembers(db, room.id)[0]!;
  const before = await ensureWorktree(db, { room, member, git: fakeGit() });
  renameAgent(db, member.agentId, 'Ada');
  const after = await ensureWorktree(db,
    { room, member: roomMembers(db, room.id)[0]!, git: fakeGit() });
  assert.equal(after.path, before.path);
  assert.equal(after.branch, before.branch);
});

test('a worktree is added with -B off the integration branch, never off a detached head', async () => {
  const db = fresh();
  const room = roomWith(db, ['Nadia']);
  const git = fakeGit();
  const wt = await ensureWorktree(db, { room, member: roomMembers(db, room.id)[0]!, git });
  const add = git.calls.find(args => args[0] === 'worktree' && args[1] === 'add')!;
  assert.deepEqual(add, ['worktree', 'add', '-B', wt.branch, wt.path, 'main']);
});

test('a failed worktree add leaves no row behind', async () => {
  const db = fresh();
  const room = roomWith(db, ['Nadia']);
  const member = roomMembers(db, room.id)[0]!;
  const git: GitFn = async (_cwd, args) => {
    if (args[0] === 'rev-parse' && args.includes('--abbrev-ref')) {
      return { stdout: 'main\n', stderr: '', code: 0 };
    }
    if (args[0] === 'rev-parse') return { stdout: 'true\n', stderr: '', code: 0 };
    return { stdout: '', stderr: 'fatal: could not create work tree', code: 128 };
  };
  await assert.rejects(() => ensureWorktree(db, { room, member, git }), /work tree/);
  assert.equal(getWorktree(db, room.id, member.agentId), null);
});
