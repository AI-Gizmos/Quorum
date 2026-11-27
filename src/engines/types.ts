import type { Engine } from '../registry.ts';

/**
 * Tokens one turn consumed.
 *
 * `totalInput` is every input token the provider counted, cached or not;
 * `uncachedInput` is the part that was not served from cache. The two CLIs
 * report these differently — Codex's `input_tokens` includes cached tokens,
 * Claude Code's excludes them — so each adapter does its own arithmetic and
 * each has a test pinning it. Getting it backwards misreports every budget
 * figure in opposite directions, silently.
 */
export type Usage = {
  totalInput: number;
  uncachedInput: number;
  output: number;
};

export type RunArgs = {
  prompt: string;
  cwd: string;
  model: string;
  /**
   * Whether this turn may change files.
   *
   * Optional and false by default, so read-only is what a caller gets
   * unless it asks otherwise. Only the proposer's rework turn asks, and
   * only with `cwd` set to that member's own worktree — the sandbox is
   * what confines a writing member to the directory it was given, which
   * is the whole basis of the worktree model.
   */
  write?: boolean;
};

export type RunResult = {
  text: string;
  usage: Usage;
  ms: number;
};

/**
 * One agent CLI, as Quorum drives it.
 *
 * Split into `argv` and `parse` so both halves are testable without
 * spawning a process; `turn.ts` owns the spawning. Named `EngineAdapter`
 * rather than `Engine` because `Engine` is the registry's string union for
 * which CLI a member uses.
 */
export interface EngineAdapter {
  readonly id: Engine;
  /** The binary to run. Defaults to `id`, which is also the CLI's name. */
  readonly command?: string;
  /** Arguments for one turn. Never includes the prompt: that goes on stdin. */
  argv(args: RunArgs): string[];
  parse(stdout: string): { text: string; usage: Usage };
  /** A settings file the adapter needs on disk before it can run. */
  settingsFile?(): string;
}

export const ZERO_USAGE: Usage = { totalInput: 0, uncachedInput: 0, output: 0 };

/** Read a JSONL stream, skipping anything that is not a JSON object. */
export function jsonLines(stdout: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') events.push(parsed as Record<string, unknown>);
    } catch {
      // A partial or non-JSON line is noise, not a failure.
    }
  }
  return events;
}
