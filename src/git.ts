import { spawn } from 'node:child_process';

/**
 * Every git invocation Quorum makes.
 *
 * Split into an injectable `GitFn` and the functions that use it for the
 * same reason plan 1 split `SpawnFn` out of `runTurn`: a unit test can pin
 * the exact argv and the exact failure without a repository on disk, and the
 * real thing gets its own integration test. `nodeGit` is the only place in
 * the codebase that spawns `git`.
 */

export type GitResult = {
  stdout: string;
  stderr: string;
  code: number | null;
};

export type GitFn = (cwd: string, args: string[]) => Promise<GitResult>;

/**
 * The most diff Quorum will put in front of a member.
 *
 * Every reviewer pays for the whole artifact in its prompt, every cycle, so
 * an uncapped diff is an uncapped bill. 64KB is roughly 16k tokens — about a
 * third of a stripped Claude turn's floor, and five times the 12.5KB diff
 * the spike measured a real three-member review over.
 */
export const MAX_DIFF_BYTES = 64_000;

/**
 * Run git for real.
 *
 * Every stream gets an error listener, and so does the child. Plan 1's turn
 * integration test established what a missing one costs: an unhandled stream
 * error is an uncaught exception that takes down the server, the database
 * handle and every open event stream with it. Nothing is written to stdin —
 * git is never asked for input here, so the pipe stays closed.
 */
export const nodeGit: GitFn = (cwd, args) =>
  new Promise(resolve => {
    const child = spawn('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const settle = (code: number | null): void => {
      if (settled) return;
      settled = true;
      resolve({ stdout, stderr, code });
    };

    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stdout.on('error', () => { /* the child closed its end */ });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.stderr.on('error', () => { /* likewise */ });

    child.on('error', error => {
      stderr += error instanceof Error ? error.message : String(error);
      settle(null);
    });
    child.on('close', code => settle(code));
  });

/** The last non-empty line of a stream: git puts hints before the fatal. */
function lastLine(text: string): string {
  const lines = text.trim().split('\n').filter(line => line.trim() !== '');
  return lines[lines.length - 1]?.trim() ?? '';
}

/**
 * Run one git command, returning its trimmed stdout.
 *
 * Throws the last stderr line, which is the sentence git wrote for a human;
 * everything above it is usually a hint about a situation we are not in.
 */
export async function git(cwd: string, args: string[], run: GitFn = nodeGit): Promise<string> {
  const result = await run(cwd, args);
  if (result.code !== 0) {
    throw new Error(lastLine(result.stderr) || `git ${args.join(' ')} failed`);
  }
  return result.stdout.trim();
}

/**
 * Refuse a folder that cannot hold a worktree, in words a human can act on.
 *
 * A repository with no commits is the second case and needs its own message:
 * `git worktree add` fails there with "invalid reference", which tells the
 * owner of a freshly `git init`-ed folder nothing about what to do next.
 */
export async function assertRepo(cwd: string, run: GitFn = nodeGit): Promise<void> {
  try {
    await git(cwd, ['rev-parse', '--is-inside-work-tree'], run);
  } catch {
    throw new Error(`project path is not a git repository: ${cwd}`);
  }
  try {
    await git(cwd, ['rev-parse', '--verify', 'HEAD'], run);
  } catch {
    throw new Error(`project path has no commits yet: ${cwd}`);
  }
}

/** The branch checked out in `cwd`. A room's integration branch. */
export function currentBranch(cwd: string, run: GitFn = nodeGit): Promise<string> {
  return git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], run);
}

/** True when nothing is staged, modified or untracked. */
export async function isClean(cwd: string, run: GitFn = nodeGit): Promise<boolean> {
  return (await git(cwd, ['status', '--porcelain'], run)) === '';
}

/**
 * Cut a diff to the budget, saying so where the member can see it.
 *
 * Measured in bytes, because the budget it protects is a token bill and
 * `String.length` counts UTF-16 units — a diff of CJK or emoji costs three
 * times what its length suggests. A line boundary is preferred, but only
 * when one falls inside the window: a minified file is one enormous line,
 * and cutting back to the previous newline there would hand the reviewers an
 * empty artifact and ask them to vote on it.
 */
function truncate(diff: string): string {
  const bytes = Buffer.from(diff, 'utf8');
  if (bytes.length <= MAX_DIFF_BYTES) return diff;

  // Decode the window, dropping a partial character at the cut.
  const window = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes.subarray(0, MAX_DIFF_BYTES))
    .replace(/\uFFFD$/, '');
  const lastNewline = window.lastIndexOf('\n');
  const kept = lastNewline > window.length / 2 ? window.slice(0, lastNewline + 1) : window;
  return `${kept}\n[... diff truncated at ${MAX_DIFF_BYTES} bytes ...]`;
}

/**
 * Refuse a ref git would read as an option.
 *
 * `ref` reaches here from an HTTP body and from whatever the human typed
 * after `/review`, and it is passed to git as a bare positional. Without
 * this, `--output=/path` makes `git diff` truncate and overwrite that file.
 */
function assertUsableRef(ref: string): void {
  if (ref.trim() === '' || ref.startsWith('-')) {
    throw new Error(`not a usable git ref: ${ref}`);
  }
}

/**
 * The diff a ref means for review.
 *
 * A range is what the human typed, so it is passed through. A plain ref is a
 * branch proposed for review, which means what it adds relative to the
 * integration branch — `--merge-base`, not a two-dot diff, so unrelated
 * commits on the integration side do not show up as removals. When that
 * comes back empty the ref is already an ancestor of HEAD, so the human
 * means that commit itself, and the fallback shows it.
 *
 * `--first-parent` on that fallback because `git show` on a merge commit
 * prints the header and no diff at all. Found by running a real review of a
 * merge commit: a member answered that it "can only see the header, not the
 * diff", which is a turn spent on nothing.
 */
export async function diffRef(cwd: string, ref: string, run: GitFn = nodeGit): Promise<string> {
  assertUsableRef(ref);
  if (ref.includes('..')) {
    return truncate(await git(cwd, ['diff', '--no-color', ref], run));
  }
  const fromMergeBase = await git(cwd, ['diff', '--no-color', '--merge-base', 'HEAD', ref], run);
  if (fromMergeBase !== '') return truncate(fromMergeBase);
  return truncate(await git(cwd, ['show', '--patch', '--first-parent', '--no-color', ref], run));
}

/** Did this merge fail because the content disagreed, or for another reason? */
function looksLikeConflict(output: string): boolean {
  return /^CONFLICT|Automatic merge failed|fix conflicts|Merge conflict in /m.test(output);
}

/**
 * Merge a member's branch into the tree at `cwd`.
 *
 * Three outcomes, not two, and the third was found by running this against a
 * repository with no configured git identity: the merge failed with
 * "Please tell me who you are", which — reported as a conflict — sent the
 * proposing member off to resolve a conflict that did not exist and spent a
 * rework cycle on the environment. A failure that is not a conflict is the
 * human's to fix, so it comes back as `error` and nobody is asked to rework
 * anything.
 *
 * On any failure the merge is aborted before returning, so the integration
 * tree is never left mid-merge for the human to discover. `--abort`'s own
 * exit code is ignored: if there was nothing to abort, there is nothing to
 * fix. `--no-ff` keeps a merge commit per approved change, which is what
 * makes the decision record line up with history.
 */
export async function mergeBranch(
  cwd: string,
  input: { branch: string; message: string },
  run: GitFn = nodeGit,
): Promise<{ merged: boolean; conflict: string | null; error: string | null }> {
  assertUsableRef(input.branch);
  const result = await run(cwd, ['merge', '--no-ff', '-m', input.message, input.branch]);
  if (result.code === 0) return { merged: true, conflict: null, error: null };

  const output = [result.stdout.trim(), result.stderr.trim()]
    .filter(text => text !== '')
    .join('\n') || `merging ${input.branch} failed`;
  await run(cwd, ['merge', '--abort']);

  return looksLikeConflict(output)
    ? { merged: false, conflict: output, error: null }
    : { merged: false, conflict: null, error: output };
}

/**
 * Stage and commit everything in a worktree.
 *
 * Quorum commits on the member's behalf rather than letting the member run
 * git. Two reasons, both found by running the real CLIs: a Codex member
 * physically cannot commit in a linked worktree, because a `workspace-write`
 * sandbox rooted at the checkout cannot write
 * `<project>/.git/worktrees/<name>/index.lock`; and giving a Claude member a
 * shell to commit with also gives it one to run `git -C <project> merge`,
 * landing its own change with no vote.
 *
 * Returns false when the member changed nothing, which the caller treats as
 * a rework that did not happen rather than re-running the same vote.
 */
export async function commitWorktree(
  cwd: string,
  message: string,
  run: GitFn = nodeGit,
): Promise<boolean> {
  if (await isClean(cwd, run)) return false;
  await git(cwd, ['add', '-A'], run);
  await git(cwd, ['commit', '-m', message], run);
  return true;
}
