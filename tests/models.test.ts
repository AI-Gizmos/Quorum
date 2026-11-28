import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { engineModels, isSuggestedModel } from '../src/models.ts';

function homeWith(configModel: string | null): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-home-'));
  if (configModel !== null) {
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'),
      `# comment\nmodel = "${configModel}"\nmodel_reasoning_effort = "medium"\n`);
  }
  return home;
}

test('each engine suggests its own models, never the other engine models', () => {
  const models = engineModels(homeWith('gpt-6.1-sol'));
  assert.ok(models.claude.models.includes('sonnet'));
  assert.ok(!models.claude.models.includes('gpt-6.1-sol'));
  assert.deepEqual(models.codex.models, ['gpt-6.1-sol']);
  assert.ok(!models.codex.models.some(m => m.includes('sonnet')));
});

test('the codex suggestion comes from the user own config, and copes without one', () => {
  assert.equal(engineModels(homeWith('gpt-6.1-sol')).codex.default, 'gpt-6.1-sol');
  const none = engineModels(homeWith(null));
  assert.deepEqual(none.codex.models, []);
  assert.equal(none.codex.default, '');
  assert.match(none.codex.note, /no aliases/);
});

test('a default is always one of the suggestions, or empty', () => {
  const models = engineModels(homeWith('gpt-6.1-sol'));
  for (const engine of ['claude', 'codex'] as const) {
    const { models: list, default: fallback } = models[engine];
    assert.ok(fallback === '' || list.includes(fallback), engine);
  }
});

test('a suggested model needs no probe; anything hand-typed does', () => {
  const home = homeWith('gpt-6.1-sol');
  assert.equal(isSuggestedModel('claude', 'sonnet', home), true);
  assert.equal(isSuggestedModel('claude', ' Sonnet ', home), true, 'spacing and case are not the mistake');
  assert.equal(isSuggestedModel('claude', 'Sonnet 5.5', home), false);
  assert.equal(isSuggestedModel('codex', 'gpt-6.1-sol', home), true);
  assert.equal(isSuggestedModel('codex', 'sonnet', home), false, 'the other engine list never counts');
  assert.equal(isSuggestedModel('codex', '', home), false, 'an empty model is not a suggestion');
});
