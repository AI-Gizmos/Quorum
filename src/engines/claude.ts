import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineAdapter, RunArgs, Usage } from './types.ts';

type ClaudeUsage = {
  input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  output_tokens?: number;
};

/**
 * Where Quorum keeps its own files. `QUORUM_HOME` exists so a test run never
 * writes into the real home directory.
 */
function quorumHome(): string {
  return process.env.QUORUM_HOME ?? path.join(os.homedir(), '.quorum');
}

/**
 * Claude Code reports `input_tokens` *excluding* cached tokens, the opposite
 * of Codex. Total is therefore the sum of all three input fields, and the
 * uncached part is `input_tokens` alone.
 */
function toUsage(raw: ClaudeUsage): Usage {
  const uncached = raw.input_tokens ?? 0;
  return {
    totalInput: uncached
      + (raw.cache_read_input_tokens ?? 0)
      + (raw.cache_creation_input_tokens ?? 0),
    uncachedInput: uncached,
    output: raw.output_tokens ?? 0,
  };
}

export const claudeEngine: EngineAdapter = {
  id: 'claude',

  /**
   * An empty settings file, written once.
   *
   * Passed to `--settings` so a member does not inherit the owner's own
   * configuration. Measured: a default-configured turn costs ~92k input
   * tokens against ~45k for a stripped one, every turn, forever.
   */
  settingsFile(): string {
    const file = path.join(quorumHome(), 'empty-settings.json');
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{}\n');
    }
    return file;
  },

  argv(args: RunArgs): string[] {
    // No --resume and no --continue: every turn is a fresh process.
    const argv = [
      '-p',
      '--output-format', 'json',
      '--model', args.model,
      '--strict-mcp-config',
      '--settings', this.settingsFile!(),
      '--allowed-tools', args.write ? 'Read,Grep,Glob,Edit,Write' : 'Read,Grep,Glob',
      '--add-dir', args.cwd,
    ];
    // acceptEdits so the tools listed above run without a prompt in a
    // non-interactive process.
    //
    // No Bash, scoped or otherwise, and never --dangerously-skip-permissions.
    // `--allowed-tools` is a pre-approval list and Claude Code headless has
    // no OS sandbox: `--add-dir` scopes the file tools but not a shell, so a
    // member with Bash could run `git -C <project> merge` and land its own
    // change with no vote. A member does not need one — Quorum commits its
    // worktree for it (`commitWorktree`).
    if (args.write) argv.push('--permission-mode', 'acceptEdits');
    return argv;
  },

  parse(stdout: string): { text: string; usage: Usage } {
    const payload = JSON.parse(stdout) as {
      result?: string;
      is_error?: boolean;
      usage?: ClaudeUsage;
    };
    if (payload.is_error) {
      // Thrown so the turn is recorded as failed. Posting this into the room
      // would attribute an authentication error to a member as if it spoke.
      throw new Error(payload.result ?? 'claude reported an error with no result text');
    }
    return { text: payload.result ?? '', usage: toUsage(payload.usage ?? {}) };
  },
};
