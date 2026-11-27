// Drives the REAL nodeGit against temporary repositories.
//
// Every other git test injects a fake, so none of them touches a real argv,
// a real exit code or a real merge. Plan 1 learned what that gap costs in
// `tests/turn.integration.test.ts`: three defects lived in exactly it.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertRepo, currentBranch, diffRef, git, isClean, mergeBranch, nodeGit,
} from '../src/git.ts';
import type { GitFn } from '../src/git.ts';

/**
 * Identity and default branch are set per repository rather than read from
 * the machine, so the suite passes on a checkout with no global git config.
 */
const IDENTITY = [
  '-c', 'user.name=Quorum Test',
  '-c', 'user.email=test@example.invalid',
  '-c', 'commit.gpgsign=false',
];

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-git-'));
}

async function run(cwd: string, args: string[]): Promise<string> {
  return git(cwd, [...IDENTITY, ...args]);
}

/** The real nodeGit, with this suite's identity flags in front of every call. */
const identityGit: GitFn = (cwd, args) => nodeGit(cwd, [...IDENTITY, ...args]);

function write(dir: string, file: string, body: string): void {
  fs.writeFileSync(path.join(dir, file), body);
}

async function emptyRepo(): Promise<string> {
  const dir = tempDir();
  await run(dir, ['-c', 'init.defaultBranch=main', 'init']);
  return dir;
}

async function tempRepo(): Promise<string> {
  const dir = await emptyRepo();
  write(dir, 'a.txt', 'one\n');
  await run(dir, ['add', 'a.txt']);
  await run(dir, ['commit', '-m', 'first']);
  return dir;
}

test('a real repo reports its branch, cleanliness and a branch diff', async () => {
  const repo = await tempRepo();
  await assertRepo(repo);
  assert.equal(await currentBranch(repo), 'main');
  assert.equal(await isClean(repo), true);

  await run(repo, ['checkout', '-b', 'feature']);
  write(repo, 'a.txt', 'changed\n');
  await run(repo, ['commit', '-am', 'change a']);
  await run(repo, ['checkout', 'main']);

  const diff = await diffRef(repo, 'feature');
  assert.match(diff, /^diff --git/m);
  assert.match(diff, /\+changed/);
  fs.rmSync(repo, { recursive: true, force: true });
});

test('a real merge lands the branch it was given', async () => {
  const repo = await tempRepo();
  await run(repo, ['checkout', '-b', 'feature']);
  write(repo, 'b.txt', 'from the branch\n');
  await run(repo, ['add', 'b.txt']);
  await run(repo, ['commit', '-m', 'add b']);
  await run(repo, ['checkout', 'main']);

  const merged = await mergeBranch(repo, { branch: 'feature', message: 'merge feature' }, identityGit);
  assert.deepEqual(merged, { merged: true, conflict: null, error: null });
  assert.equal(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8'), 'from the branch\n');
  fs.rmSync(repo, { recursive: true, force: true });
});

test('a real merge conflict reports it and leaves no merge in progress', async () => {
  const repo = await tempRepo();
  await run(repo, ['checkout', '-b', 'feature']);
  write(repo, 'a.txt', 'branch version\n');
  await run(repo, ['commit', '-am', 'branch changes a']);
  await run(repo, ['checkout', 'main']);
  write(repo, 'a.txt', 'main version\n');
  await run(repo, ['commit', '-am', 'main changes a']);
  const headBefore = await run(repo, ['rev-parse', 'HEAD']);

  const out = await mergeBranch(repo, { branch: 'feature', message: 'merge feature' }, identityGit);
  assert.equal(out.merged, false);
  assert.match(out.conflict!, /a\.txt/);
  assert.equal(out.error, null, 'a real conflict is a conflict, not an error');
  assert.equal(await isClean(repo), true, 'merge --abort ran');
  assert.equal(await run(repo, ['rev-parse', 'HEAD']), headBefore);
  fs.rmSync(repo, { recursive: true, force: true });
});

test('an empty repository and a non-repository both fail by name', async () => {
  const plain = tempDir();
  await assert.rejects(() => assertRepo(plain), /not a git repository/);
  const empty = await emptyRepo();
  await assert.rejects(() => assertRepo(empty), /no commits yet/);
  fs.rmSync(plain, { recursive: true, force: true });
  fs.rmSync(empty, { recursive: true, force: true });
});

// Found by running a real review: `/review HEAD` on a merge commit handed the
// members a commit header and nothing else, and one of them said so.
test('a merge commit yields a reviewable diff, not just its header', async () => {
  const repo = await tempRepo();
  await run(repo, ['checkout', '-b', 'feature']);
  write(repo, 'b.txt', 'from the branch\n');
  await run(repo, ['add', 'b.txt']);
  await run(repo, ['commit', '-m', 'add b']);
  await run(repo, ['checkout', 'main']);
  await run(repo, ['merge', '--no-ff', '-m', 'merge feature', 'feature']);

  const diff = await diffRef(repo, 'HEAD');
  assert.match(diff, /^diff --git/m, 'the merge has a reviewable diff');
  assert.match(diff, /\+from the branch/);
  fs.rmSync(repo, { recursive: true, force: true });
});

test('a ref already merged yields that commit own diff rather than nothing', async () => {
  const repo = await tempRepo();
  const sha = await run(repo, ['rev-parse', 'HEAD']);
  const diff = await diffRef(repo, sha);
  assert.match(diff, /^diff --git/m);
  assert.match(diff, /\+one/);
  fs.rmSync(repo, { recursive: true, force: true });
});
