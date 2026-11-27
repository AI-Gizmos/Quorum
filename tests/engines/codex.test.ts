import { test } from 'node:test';
import assert from 'node:assert';
import { codexEngine } from '../../src/engines/codex.ts';

test('codex argv never resumes and always sandboxes read-only', () => {
  const a = codexEngine.argv({ prompt: 'hi', cwd: '/tmp/x', model: 'gpt-5-codex' });
  assert.deepEqual(a, ['exec', '--json', '--sandbox', 'read-only', '-C', '/tmp/x',
    '-m', 'gpt-5-codex']);
  assert.ok(!a.includes('resume'));
});

test('codex parse reads the turn.completed usage and the agent message', () => {
  const stdout = [
    '{"type":"thread.started","thread_id":"t1"}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"Looks fine."}}',
    '{"type":"turn.completed","usage":{"input_tokens":20460,"cached_input_tokens":13184,"output_tokens":170,"reasoning_output_tokens":30}}',
  ].join('\n');
  const { text, usage } = codexEngine.parse(stdout);
  assert.equal(text, 'Looks fine.');
  assert.deepEqual(usage, { totalInput: 20460, uncachedInput: 7276, output: 200 });
});

test('codex parse survives interleaved non-json lines', () => {
  assert.equal(codexEngine.parse('Reading additional input from stdin...\n' +
    '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}').text, 'ok');
});

test('the last agent message and the last usage win', () => {
  const stdout = [
    '{"type":"item.completed","item":{"type":"agent_message","text":"first"}}',
    '{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1}}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"second"}}',
    '{"type":"turn.completed","usage":{"input_tokens":9,"cached_input_tokens":2,"output_tokens":3}}',
  ].join('\n');
  const { text, usage } = codexEngine.parse(stdout);
  assert.equal(text, 'second');
  assert.deepEqual(usage, { totalInput: 9, uncachedInput: 7, output: 3 });
});

test('missing usage reports zeros rather than throwing', () => {
  assert.deepEqual(codexEngine.parse('{"type":"turn.started"}').usage,
    { totalInput: 0, uncachedInput: 0, output: 0 });
});

test('the adapter id matches the registry engine value', () => {
  assert.equal(codexEngine.id, 'codex');
});
