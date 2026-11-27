import type { EngineAdapter, RunArgs, Usage } from './types.ts';
import { ZERO_USAGE, jsonLines } from './types.ts';

/**
 * Codex wraps the provider's error as a JSON string inside its own error
 * message. The human needs the sentence, not the envelope.
 */
function unwrap(message: string): string {
  try {
    const parsed = JSON.parse(message) as { error?: { message?: string }; message?: string };
    return parsed.error?.message ?? parsed.message ?? message;
  } catch {
    return message;
  }
}

type CodexUsage = {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
};

/** Codex counts cached tokens inside `input_tokens`, so uncached is the remainder. */
function toUsage(raw: CodexUsage): Usage {
  const total = raw.input_tokens ?? 0;
  const cached = raw.cached_input_tokens ?? 0;
  return {
    totalInput: total,
    uncachedInput: total - cached,
    output: (raw.output_tokens ?? 0) + (raw.reasoning_output_tokens ?? 0),
  };
}

export const codexEngine: EngineAdapter = {
  id: 'codex',

  argv(args: RunArgs): string[] {
    // No `resume`: a turn is always a fresh session. Resuming lets the agent
    // accumulate its own history, which measured at twice the tokens of
    // replaying a curated transcript, and grows without bound.
    return [
      'exec',
      '--json',
      // workspace-write confines the member to the directory given by -C,
      // which for a writing turn is its own worktree. The sandbox is never
      // bypassed: that flag would let one member edit another's checkout.
      '--sandbox', args.write ? 'workspace-write' : 'read-only',
      '-C', args.cwd,
      '-m', args.model,
    ];
  },

  parse(stdout: string): { text: string; usage: Usage } {
    let text = '';
    let usage: Usage = ZERO_USAGE;
    let failure: string | null = null;

    for (const event of jsonLines(stdout)) {
      // Codex exits 0 even when the turn failed — a refused model, say — and
      // reports it in the stream. Without this the room shows a turn counter
      // ticking up and no message, which is indistinguishable from a member
      // deciding it had nothing to add. Note an `item.completed` of type
      // `error` is only a warning (fallback model metadata) and is not fatal.
      if (event.type === 'turn.failed') {
        const error = event.error as { message?: string } | undefined;
        failure = error?.message ? unwrap(error.message) : 'the turn failed with no reason given';
      }
      if (event.type === 'error' && typeof event.message === 'string') {
        failure = unwrap(event.message);
      }
      if (event.type === 'turn.completed' && event.usage) {
        usage = toUsage(event.usage as CodexUsage);
      }
      if (event.type === 'item.completed') {
        const item = event.item as { type?: string; text?: string } | undefined;
        if (item?.type === 'agent_message' && typeof item.text === 'string') {
          text = item.text;
        }
      }
    }
    if (failure !== null) throw new Error(failure);
    return { text, usage };
  },
};
