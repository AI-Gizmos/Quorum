import fs from 'node:fs';
import path from 'node:path';
import type { EngineAdapter } from './engines/types.ts';
import { lastLine, nodeSpawn, type SpawnFn } from './turn.ts';
import { git, nodeGit, type GitFn } from './git.ts';

/**
 * Whether a member pinned to this model could actually take a turn.
 *
 * Asking the CLI is the only honest answer: model names change faster than
 * any list Quorum could carry, and whether an account can reach one is the
 * provider's business. The alternative — find out mid-review — costs a
 * whole turn, posts "could not answer" where a reviewer's words should be,
 * and leaves the room a reviewer short.
 */
export type ProbeResult = { ok: true } | { ok: false; reason: string };

/** Small enough that a refused model costs nothing and a good one costs little. */
const PROBE_PROMPT = 'Reply with the single word: ok';

/** A probe talks to the provider once; it should not sit there for a turn's worth. */
const DEFAULT_PROBE_TIMEOUT_MS = 120_000;

/**
 * An empty git repository for probes to run in.
 *
 * Codex refuses to run outside a repository, and the probe must use the same
 * argv a real turn uses or it proves nothing about real turns. Created once
 * under Quorum's own home, never inside anybody's project.
 */
export async function probeRepo(home: string, run: GitFn = nodeGit): Promise<string> {
  const dir = path.join(home, 'probe');
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(dir, '.git'))) await git(dir, ['init'], run);
  return dir;
}

export async function probeModel(input: {
  engine: EngineAdapter;
  model: string;
  cwd: string;
  spawn?: SpawnFn;
  timeoutMs?: number;
}): Promise<ProbeResult> {
  const { engine, model, cwd } = input;
  const spawn = input.spawn ?? nodeSpawn;
  const timeoutMs = input.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const binary = engine.command ?? engine.id;

  let result;
  try {
    // No `write`: a probe reads nothing and changes nothing. The argv is
    // otherwise exactly a reviewer's, so a probe that passes means a review
    // turn can run.
    result = await spawn(
      binary,
      engine.argv({ prompt: PROBE_PROMPT, cwd, model }),
      PROBE_PROMPT,
      { cwd, timeoutMs },
    );
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }

  if (result.startError) {
    return { ok: false, reason: `could not start "${binary}": ${result.startError}` };
  }
  if (result.timedOut) {
    return { ok: false, reason: `"${binary}" timed out after ${timeoutMs}ms` };
  }

  // Parsed before the exit code is judged, for the reason `runTurn` gives:
  // both CLIs report the provider's refusal in their own output stream and
  // leave stderr to progress chatter, so the exit code names the wrong thing.
  try {
    engine.parse(result.stdout);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }

  if (result.code !== 0) {
    return {
      ok: false,
      reason: lastLine(result.stderr) || `"${binary}" exited with code ${result.code}`,
    };
  }
  return { ok: true };
}
