// Drives the probe through the REAL nodeSpawn and the REAL nodeGit.
// The unit tests inject both, so none of them would have caught the thing
// that actually bit: `codex exec` refuses to run at all outside a git
// repository, which is why a probe needs a repository of its own.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ZERO_USAGE, type EngineAdapter } from '../src/engines/types.ts';
import { claudeEngine } from '../src/engines/claude.ts';
import { probeModel, probeRepo } from '../src/probe.ts';

/** An adapter that runs a shell script in place of a vendor CLI. */
function shellEngine(script: string, parse?: EngineAdapter['parse']): EngineAdapter {
  return {
    id: 'codex',
    command: '/bin/sh',
    argv: () => ['-c', script],
    parse: parse ?? ((stdout: string) => ({ text: stdout.trim(), usage: ZERO_USAGE })),
  };
}

function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-probe-int-'));
}

test('the probe directory is a real git repository, which is what codex demands', async () => {
  const home = tempHome();
  try {
    const dir = await probeRepo(home);
    assert.ok(fs.existsSync(path.join(dir, '.git')), 'git init actually ran');
    // The check codex itself makes before it will run.
    const inside = await probeModel({
      engine: shellEngine('git rev-parse --is-inside-work-tree'),
      model: 'whatever',
      cwd: dir,
    });
    assert.deepEqual(inside, { ok: true });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a second probe reuses the repository instead of re-initialising it', async () => {
  const home = tempHome();
  try {
    const first = await probeRepo(home);
    fs.writeFileSync(path.join(first, 'marker'), 'x');
    const second = await probeRepo(home);
    assert.equal(second, first);
    assert.ok(fs.existsSync(path.join(second, 'marker')), 'the same repository, not a fresh one');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a CLI that reports a refused model on stdout and exits 1 is read correctly', async () => {
  const home = tempHome();
  try {
    // Byte for byte what Claude Code prints for an unrecognised model:
    // the explanation on stdout as JSON, progress noise on stderr, exit 1.
    const payload = JSON.stringify({
      is_error: true,
      result: "There's an issue with the selected model (Sonnet 5.5)."
        + ' It may not exist or you may not have access to it.',
      usage: {},
    });
    const file = path.join(home, 'payload.json');
    fs.writeFileSync(file, payload);
    const script = `echo '[claude-code:unrecognized_model]' >&2; cat '${file}'; exit 1`;
    const result = await probeModel({
      engine: shellEngine(script, claudeEngine.parse),
      model: 'Sonnet 5.5',
      cwd: await probeRepo(home),
    });
    assert.equal(result.ok, false);
    assert.match(result.ok ? '' : result.reason, /selected model \(Sonnet 5\.5\)/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a CLI that is not on the path fails the probe instead of throwing', async () => {
  const home = tempHome();
  try {
    const missing: EngineAdapter = {
      id: 'codex',
      command: 'quorum-no-such-binary',
      argv: () => [],
      parse: () => ({ text: 'ok', usage: ZERO_USAGE }),
    };
    const result = await probeModel({
      engine: missing, model: 'whatever', cwd: await probeRepo(home),
    });
    assert.equal(result.ok, false);
    assert.match(result.ok ? '' : result.reason, /quorum-no-such-binary/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
