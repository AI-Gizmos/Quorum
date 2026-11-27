// Real git, real worktrees. The unit tests inject a fake, so none of them
// touches a real `worktree add`, a real branch or a real project folder.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from '../src/db.ts';
import { importAgent } from '../src/registry.ts';
import { createRoom, roomMembers } from '../src/rooms.ts';
import type { Member, Room } from '../src/rooms.ts';
import { currentBranch, isClean, mergeBranch } from '../src/git.ts';
import {
  ensureWorktree, getWorktree, refreshWorktree, removeWorktree,
} from '../src/worktrees.ts';
import {
  commitAll, emptyRepo, identityGit, remove, run, tempDir, tempRepo, write,
} from './helpers/git-repo.ts';

function roomOver(projectPath: string, names = ['Nadia']): {
  db: DatabaseSync; room: Room; members: Member[];
} {
  const db = openDb(':memory:');
  migrate(db);
  const ids = names.map((name, i) =>
    importAgent(db, { engine: 'codex', model: `m${i}`, name }).id);
  const room = createRoom(db, { name: 'r', projectPath, memberIds: ids });
  return { db, room, members: roomMembers(db, room.id) };
}

// Review Focus 1
test('a project folder that is not a repo, or has no commits, fails by name', async () => {
  const plain = tempDir();
  const { db, room, members } = roomOver(plain);
  await assert.rejects(() => ensureWorktree(db, { room, member: members[0]!, git: identityGit }),
    /not a git repository/);

  const empty = await emptyRepo();
  const second = roomOver(empty);
  await assert.rejects(
    () => ensureWorktree(second.db, { room: second.room, member: second.members[0]!, git: identityGit }),
    /no commits yet/);
  assert.equal(getWorktree(second.db, second.room.id, second.members[0]!.agentId), null);
  remove(plain);
  remove(empty);
});

// I3: Review Focus 1 — in a linked worktree `.git` is a FILE, not a
// directory, and this project's own conventions recommend working in one.
test('a project folder that is itself a linked worktree works', async () => {
  const main = await tempRepo();
  const linked = path.join(path.dirname(main), `${path.basename(main)}-linked`);
  await run(main, ['worktree', 'add', '-b', 'side', linked]);
  assert.ok(fs.statSync(path.join(linked, '.git')).isFile(), 'a linked worktree .git is a file');

  const { db, room, members } = roomOver(linked);
  const wt = await ensureWorktree(db, { room, member: members[0]!, git: identityGit });
  assert.ok(fs.existsSync(path.join(wt.path, 'a.txt')));
  assert.equal(await isClean(linked), true, 'no untracked .quorum in the linked worktree');
  remove(main);
  remove(linked);
});

test('a real worktree is a full checkout on its own branch and leaves the project clean', async () => {
  const repo = await tempRepo();
  const { db, room, members } = roomOver(repo);
  const wt = await ensureWorktree(db, { room, member: members[0]!, git: identityGit });

  assert.ok(fs.existsSync(path.join(wt.path, 'a.txt')), 'a full checkout, not an empty folder');
  assert.equal(await currentBranch(wt.path), 'quorum/nadia');
  // Review Focus 1: the human's own repository must not gain untracked files.
  assert.equal(await isClean(repo), true);
  assert.match(fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8'), /^\.quorum\/$/m);
  remove(repo);
});

test('a checkout deleted behind Quorum back is remade rather than failing forever', async () => {
  const repo = await tempRepo();
  const { db, room, members } = roomOver(repo);
  const first = await ensureWorktree(db, { room, member: members[0]!, git: identityGit });
  fs.rmSync(first.path, { recursive: true, force: true });

  const again = await ensureWorktree(db, { room, member: members[0]!, git: identityGit });
  assert.equal(again.path, first.path);
  assert.ok(fs.existsSync(path.join(again.path, 'a.txt')));
  remove(repo);
});

test('a merged member branch is moved up to the integration head, keeping the checkout', async () => {
  const repo = await tempRepo();
  const { db, room, members } = roomOver(repo);
  const wt = await ensureWorktree(db, { room, member: members[0]!, git: identityGit });

  write(wt.path, 'feature.txt', 'from the member\n');
  await commitAll(wt.path, 'add feature');
  const merged = await mergeBranch(repo, { branch: wt.branch, message: 'merge' }, identityGit);
  assert.equal(merged.merged, true);

  await refreshWorktree(db, { room, worktree: wt, git: identityGit });
  assert.equal(await run(wt.path, ['rev-parse', 'HEAD']), await run(repo, ['rev-parse', 'HEAD']));
  assert.ok(fs.existsSync(wt.path), 'the checkout is kept, not remade');
  assert.equal(await currentBranch(wt.path), wt.branch, 'still on its own branch');
  remove(repo);
});

test('removeWorktree deletes the checkout, the branch and the row', async () => {
  const repo = await tempRepo();
  const { db, room, members } = roomOver(repo);
  const wt = await ensureWorktree(db, { room, member: members[0]!, git: identityGit });

  await removeWorktree(db, { room, agentId: members[0]!.agentId, git: identityGit });
  assert.equal(fs.existsSync(wt.path), false);
  assert.equal(getWorktree(db, room.id, members[0]!.agentId), null);
  await assert.rejects(() => run(repo, ['rev-parse', '--verify', wt.branch]));
  assert.equal(await isClean(repo), true);
  remove(repo);
});

// I4: two rooms over one project folder must not fight over branch names.
test('two rooms over the same project folder get different branches', async () => {
  // One database, as it would be in a running Quorum: the same person points
  // two rooms at one repository, with a member of the same name in each.
  const repo = await tempRepo();
  const { db, room: first, members } = roomOver(repo, ['Nadia']);
  const second = createRoom(db, { name: 'other', projectPath: repo,
    memberIds: [members[0]!.agentId] });

  const a = await ensureWorktree(db, { room: first, member: members[0]!, git: identityGit });
  const b = await ensureWorktree(db, {
    room: second, member: roomMembers(db, second.id)[0]!, git: identityGit,
  });
  assert.notEqual(a.branch, b.branch);
  assert.notEqual(a.path, b.path);
  assert.equal(await isClean(repo), true);
  remove(repo);
});

test('three members get three checkouts that do not see each other work', async () => {
  const repo = await tempRepo();
  const { db, room, members } = roomOver(repo, ['Nadia', 'Ada', 'Rex']);
  const trees = [];
  for (const member of members) {
    trees.push(await ensureWorktree(db, { room, member, git: identityGit }));
  }
  assert.equal(new Set(trees.map(t => t.path)).size, 3);

  await Promise.all(trees.map((t, i) => {
    write(t.path, `f${i}.txt`, String(i));
    return commitAll(t.path, `add f${i}`);
  }));
  for (const [i, t] of trees.entries()) {
    assert.equal(await isClean(t.path), true);
    assert.ok(fs.existsSync(path.join(t.path, `f${i}.txt`)));
    assert.equal(fs.existsSync(path.join(t.path, `f${(i + 1) % 3}.txt`)), false,
      'a member only sees its own work');
  }
  remove(repo);
});
