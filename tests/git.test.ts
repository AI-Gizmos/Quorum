import { test } from 'node:test';
import assert from 'node:assert';
import {
  MAX_DIFF_BYTES, assertRepo, diffRef, git, isClean, mergeBranch,
} from '../src/git.ts';
import type { GitFn, GitResult } from '../src/git.ts';

type Call = { cwd: string; args: string[] };

/** A GitFn that answers every invocation the same way, recording the calls. */
function fakeGit(result: GitResult): GitFn & { calls: Call[] } {
  const calls: Call[] = [];
  const run = (async (cwd: string, args: string[]) => {
    calls.push({ cwd, args });
    return result;
  }) as GitFn & { calls: Call[] };
  run.calls = calls;
  return run;
}

/** A GitFn that answers each invocation in turn, then repeats the last. */
function fakeGitSequence(results: GitResult[]): GitFn & { calls: Call[] } {
  const calls: Call[] = [];
  const run = (async (cwd: string, args: string[]) => {
    const result = results[Math.min(calls.length, results.length - 1)]!;
    calls.push({ cwd, args });
    return result;
  }) as GitFn & { calls: Call[] };
  run.calls = calls;
  return run;
}

const ok = (stdout: string): GitResult => ({ stdout, stderr: '', code: 0 });

test('git throws the last stderr line, not the whole stream', async () => {
  const run = fakeGit({ stdout: '', stderr: 'hint: something\nfatal: bad revision\n', code: 128 });
  await assert.rejects(() => git('/tmp', ['rev-parse', 'nope'], run), /fatal: bad revision/);
});

test('git returns trimmed stdout on success', async () => {
  assert.equal(await git('/tmp', ['rev-parse', 'HEAD'], fakeGit(ok('abc123\n'))), 'abc123');
});

test('a non-zero exit with an empty stderr still names the command', async () => {
  await assert.rejects(
    () => git('/tmp', ['merge', 'x'], fakeGit({ stdout: '', stderr: '', code: 1 })),
    /merge x/,
  );
});

test('assertRepo names the two ways a folder can fail to be usable', async () => {
  await assert.rejects(
    () => assertRepo('/tmp/x', fakeGit({ stdout: '', stderr: 'fatal: not a git repository', code: 128 })),
    /not a git repository/);
  await assert.rejects(
    () => assertRepo('/tmp/x', fakeGitSequence([
      { stdout: 'true', stderr: '', code: 0 },
      { stdout: '', stderr: 'fatal: needed a single revision', code: 128 },
    ])),
    /has no commits yet/);
});

test('isClean reads the porcelain status, not the exit code', async () => {
  assert.equal(await isClean('/tmp', fakeGit(ok('\n'))), true);
  assert.equal(await isClean('/tmp', fakeGit(ok(' M a.txt\n'))), false);
});

test('a diff larger than the cap is truncated with a marker, not sent whole', async () => {
  const huge = 'diff --git a/x b/x\n' + 'x'.repeat(MAX_DIFF_BYTES * 2);
  const out = await diffRef('/tmp', 'HEAD', fakeGit(ok(huge)));
  assert.ok(out.length < MAX_DIFF_BYTES + 200);
  assert.match(out, /truncated/i);
});

test('a range is passed to git diff unchanged, and a plain ref goes through the merge base', async () => {
  const range = fakeGit(ok('diff --git a/x b/x\n'));
  await diffRef('/tmp', 'main..feature', range);
  assert.deepEqual(range.calls[0]!.args, ['diff', '--no-color', 'main..feature']);

  const plain = fakeGit(ok('diff --git a/x b/x\n'));
  await diffRef('/tmp', 'feature', plain);
  assert.deepEqual(plain.calls[0]!.args,
    ['diff', '--no-color', '--merge-base', 'HEAD', 'feature']);
});

test('an empty merge-base diff falls back to the commit own patch', async () => {
  const run = fakeGitSequence([ok('\n'), ok('diff --git a/x b/x\n+one')]);
  const out = await diffRef('/tmp', 'abc123', run);
  // --first-parent because `git show` on a merge commit prints only the
  // header by default: a member asked to review one sees nothing to review.
  assert.deepEqual(run.calls[1]!.args,
    ['show', '--patch', '--first-parent', '--no-color', 'abc123']);
  assert.match(out, /\+one/);
});

// I2: a ref is user input, and git reads a leading dash as an option.
test('a ref that git would read as an option is refused, not passed through', async () => {
  const run = fakeGit(ok('whatever'));
  for (const ref of ['--output=/tmp/victim', '-o/tmp/victim', '--upload-pack=touch /tmp/x']) {
    await assert.rejects(() => diffRef('/tmp', ref, run), /not a usable git ref/);
  }
  assert.equal(run.calls.length, 0, 'git was never run');
});

test('a ref with a dash inside it is still fine', async () => {
  const run = fakeGit(ok('diff --git a/x b/x\n'));
  await diffRef('/tmp', 'feature-x', run);
  assert.equal(run.calls.length, 1);
});

// I7: the cap exists to bound what every reviewer pays for, every cycle.
test('the diff cap counts bytes, not UTF-16 units', async () => {
  const cjk = `diff --git a/x b/x\n${'漢字\n'.repeat(40_000)}`;
  const out = await diffRef('/tmp', 'HEAD', fakeGit(ok(cjk)));
  assert.ok(Buffer.byteLength(out) < MAX_DIFF_BYTES + 200,
    `delivered ${Buffer.byteLength(out)} bytes`);
});

// I7: the other direction — a cut that lands inside one enormous line must
// not throw the whole diff away and leave reviewers voting on nothing.
test('a diff whose second line is enormous is cut mid-line, not emptied', async () => {
  const minified = `diff --git a/x b/x\n+${'a'.repeat(MAX_DIFF_BYTES * 2)}`;
  const out = await diffRef('/tmp', 'HEAD', fakeGit(ok(minified)));
  assert.ok(Buffer.byteLength(out) < MAX_DIFF_BYTES + 200);
  assert.ok(out.length > 1000, `kept only ${out.length} characters`);
  assert.match(out, /truncated/i);
});

test('a merge that conflicts reports the conflict and aborts', async () => {
  const run = fakeGitSequence([
    { stdout: '', stderr: 'CONFLICT (content): Merge conflict in a.txt\nAutomatic merge failed', code: 1 },
    { stdout: '', stderr: '', code: 0 },
  ]);
  const out = await mergeBranch('/tmp', { branch: 'quorum/nadia', message: 'm' }, run);
  assert.equal(out.merged, false);
  assert.match(out.conflict!, /Merge conflict in a.txt/);
  assert.equal(out.error, null);
  assert.deepEqual(run.calls[1]!.args, ['merge', '--abort']);
});

test('a merge that fails for a reason that is not a conflict says so separately', async () => {
  // Found by running the real thing: a repository with no configured git
  // identity fails the merge with "Committer identity unknown". Reported as a
  // conflict, that sends the proposing member off to resolve a conflict that
  // does not exist, and the room spends a rework cycle on the environment.
  const run = fakeGitSequence([
    { stdout: '', stderr: '*** Please tell me who you are.\nfatal: unable to auto-detect email address', code: 128 },
    { stdout: '', stderr: '', code: 0 },
  ]);
  const out = await mergeBranch('/tmp', { branch: 'quorum/nadia', message: 'm' }, run);
  assert.equal(out.merged, false);
  assert.equal(out.conflict, null, 'not a conflict');
  assert.match(out.error!, /unable to auto-detect email address/);
  assert.deepEqual(run.calls[1]!.args, ['merge', '--abort'], 'still left no merge in progress');
});

test('a merge that succeeds reports merged with no conflict', async () => {
  const run = fakeGit(ok('Merge made by the recursive strategy.'));
  const out = await mergeBranch('/tmp', { branch: 'quorum/nadia', message: 'take it' }, run);
  assert.deepEqual(out, { merged: true, conflict: null, error: null });
  assert.deepEqual(run.calls[0]!.args, ['merge', '--no-ff', '-m', 'take it', 'quorum/nadia']);
});
