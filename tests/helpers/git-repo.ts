// Temporary git repositories for the integration tests.
//
// Identity and default branch are set per repository rather than read from
// the machine, so the suite passes on a checkout with no global git config
// and does not depend on which default branch name git was built with.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git, nodeGit } from '../../src/git.ts';
import type { GitFn } from '../../src/git.ts';

const IDENTITY = [
  '-c', 'user.name=Quorum Test',
  '-c', 'user.email=test@example.invalid',
  '-c', 'commit.gpgsign=false',
];

/** The real nodeGit with this suite's identity in front of every call. */
export const identityGit: GitFn = (cwd, args) => nodeGit(cwd, [...IDENTITY, ...args]);

export function tempDir(prefix = 'quorum-repo-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function run(cwd: string, args: string[]): Promise<string> {
  return git(cwd, [...IDENTITY, ...args]);
}

export function write(dir: string, file: string, body: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), body);
}

/** An initialised repository with no commits — the second way to fail. */
export async function emptyRepo(): Promise<string> {
  const dir = tempDir();
  await run(dir, ['-c', 'init.defaultBranch=main', 'init']);
  return dir;
}

/** A repository on `main` with one commit of `a.txt`. */
export async function tempRepo(): Promise<string> {
  const dir = await emptyRepo();
  write(dir, 'a.txt', 'one\n');
  await run(dir, ['add', 'a.txt']);
  await run(dir, ['commit', '-m', 'first']);
  return dir;
}

/** Stage everything in `dir` and commit it. */
export async function commitAll(dir: string, message: string): Promise<void> {
  await run(dir, ['add', '-A']);
  await run(dir, ['commit', '-m', message]);
}

export function remove(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}
