import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeEngine } from '../src/engines/claude.ts';
import { codexEngine } from '../src/engines/codex.ts';
import type { SpawnFn } from '../src/turn.ts';
import { probeModel, probeRepo } from '../src/probe.ts';
import type { GitFn } from '../src/git.ts';

// claudeEngine writes an empty settings file; keep it out of the real home.
process.env.QUORUM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-probe-home-'));

const CODEX_OK = [
  '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}',
  '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":0,"output_tokens":1}}',
].join('\n');

/** What Claude Code really prints for a model it does not recognise. */
const CLAUDE_BAD_MODEL = JSON.stringify({
  is_error: true,
  result: "There's an issue with the selected model (Sonnet 5.5)."
    + ' It may not exist or you may not have access to it.',
  usage: {},
});

type Call = { cmd: string; argv: string[]; cwd: string };

function recorder(result: Partial<Awaited<ReturnType<SpawnFn>>>) {
  const calls: Call[] = [];
  const fn: SpawnFn = async (cmd, argv, _stdin, options) => {
    calls.push({ cmd, argv, cwd: options.cwd });
    return {
      stdout: '', stderr: '', code: 0, timedOut: false, startError: null, ...result,
    };
  };
  return { fn, calls };
}

test('a model the CLI answers with is usable', async () => {
  const { fn } = recorder({ stdout: CODEX_OK });
  const result = await probeModel({
    engine: codexEngine, model: 'gpt-6.1-sol', cwd: '/tmp/probe', spawn: fn,
  });
  assert.deepEqual(result, { ok: true });
});

test('the engine says in its own words why a model is unusable', async () => {
  const { fn } = recorder({ stdout: CLAUDE_BAD_MODEL, code: 1 });
  const result = await probeModel({
    engine: claudeEngine, model: 'Sonnet 5.5', cwd: '/tmp/probe', spawn: fn,
  });
  assert.equal(result.ok, false);
  assert.match(result.ok ? '' : result.reason, /selected model \(Sonnet 5\.5\)/);
});

test('a CLI that is not installed is reported as that, not as a bad model', async () => {
  const { fn } = recorder({ startError: 'spawn codex ENOENT' });
  const result = await probeModel({
    engine: codexEngine, model: 'gpt-6.1-sol', cwd: '/tmp/probe', spawn: fn,
  });
  assert.equal(result.ok, false);
  assert.match(result.ok ? '' : result.reason, /codex.*ENOENT/);
});

test('a probe that hangs is a failure, not a pass', async () => {
  const { fn } = recorder({ timedOut: true, code: null });
  const result = await probeModel({
    engine: codexEngine, model: 'gpt-6.1-sol', cwd: '/tmp/probe', spawn: fn, timeoutMs: 50,
  });
  assert.equal(result.ok, false);
  assert.match(result.ok ? '' : result.reason, /timed out/);
});

test('a CLI that exits non-zero without explaining itself still fails the probe', async () => {
  const { fn } = recorder({ stdout: CODEX_OK, code: 2, stderr: 'not logged in\n' });
  const result = await probeModel({
    engine: codexEngine, model: 'gpt-6.1-sol', cwd: '/tmp/probe', spawn: fn,
  });
  assert.equal(result.ok, false);
  assert.match(result.ok ? '' : result.reason, /not logged in/);
});

test('the probe cannot write: it runs the same read-only turn a reviewer does', async () => {
  const { fn, calls } = recorder({ stdout: '{"result":"ok","usage":{}}' });
  await probeModel({ engine: claudeEngine, model: 'sonnet', cwd: '/tmp/probe', spawn: fn });
  const argv = calls[0]!.argv.join(' ');
  assert.match(argv, /--allowed-tools Read,Grep,Glob/);
  assert.doesNotMatch(argv, /Edit,Write/);
  assert.doesNotMatch(argv, /acceptEdits/);
  assert.equal(calls[0]!.cwd, '/tmp/probe');
});

test('the probe repository is created once and reused', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-probe-'));
  const seen: string[][] = [];
  // A fake that leaves behind what the real `git init` leaves behind:
  // without it the second call cannot tell the repository already exists.
  const git: GitFn = async (cwd, args) => {
    seen.push(args);
    if (args[0] === 'init') fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
    return { stdout: '', stderr: '', code: 0 };
  };
  try {
    const first = await probeRepo(home, git);
    const second = await probeRepo(home, git);
    assert.equal(first, second);
    assert.equal(seen.length, 1, 'git init runs once, not on every import');
    assert.deepEqual(seen[0], ['init']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
