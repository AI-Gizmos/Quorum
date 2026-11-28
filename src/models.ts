import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Engine } from './registry.ts';

/**
 * Model suggestions per engine.
 *
 * Suggestions, not a whitelist: the UI offers them in a dropdown and still
 * accepts anything typed, because model names change faster than this file
 * and only the human's own account knows what it can reach. Picking one from
 * the wrong engine is the mistake worth preventing — a Codex member pinned
 * to `sonnet-5-5` fails every turn, and the room reports it as a member that
 * could not answer.
 */
export type EngineModels = {
  models: string[];
  default: string;
  /** Shown under the field, so a stale list is obviously a suggestion. */
  note: string;
};

/** Aliases Claude Code resolves to the current model in each family. */
const CLAUDE_MODELS = ['opus', 'sonnet', 'haiku', 'fable'];

/** Codex names no aliases, so the one place to look is the user's own config. */
function codexConfigModel(home: string): string | null {
  try {
    const config = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
    const match = /^\s*model\s*=\s*["']([^"']+)["']/m.exec(config);
    return match ? match[1]! : null;
  } catch {
    return null;
  }
}

export function engineModels(home: string = os.homedir()): Record<Engine, EngineModels> {
  const configured = codexConfigModel(home);
  return {
    claude: {
      models: CLAUDE_MODELS,
      default: 'sonnet',
      note: 'An alias picks the current model in that family. A full model id works too.',
    },
    codex: {
      models: configured ? [configured] : [],
      default: configured ?? '',
      note: configured
        ? `From your ~/.codex/config.toml. Any model your account can reach works.`
        : 'Codex has no aliases — use the model id your account can reach.',
    },
  };
}

/**
 * Whether this model is one Quorum already offered for that engine.
 *
 * The import probe is skipped for these: they came from the dropdown or
 * from the user's own Codex config, so a round-trip to the provider would
 * charge for confirming what Quorum itself proposed. Everything else is
 * hand-typed, and hand-typed is where `Sonnet 5.5` comes from.
 */
export function isSuggestedModel(
  engine: Engine,
  model: string,
  home: string = os.homedir(),
): boolean {
  const wanted = model.trim().toLowerCase();
  if (wanted === '') return false;
  return engineModels(home)[engine].models.some(known => known.toLowerCase() === wanted);
}
