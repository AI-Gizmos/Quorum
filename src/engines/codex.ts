import type { EngineAdapter, RunArgs, Usage } from './types.ts';
import { ZERO_USAGE, jsonLines } from './types.ts';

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
      '--sandbox', 'read-only',
      '-C', args.cwd,
      '-m', args.model,
    ];
  },

  parse(stdout: string): { text: string; usage: Usage } {
    let text = '';
    let usage: Usage = ZERO_USAGE;

    for (const event of jsonLines(stdout)) {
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
    return { text, usage };
  },
};
