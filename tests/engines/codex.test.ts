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

// Found by end-to-end verification: codex reports a refused model as a
// turn.failed event while still exiting 0, which previously surfaced to the
// human as a turn counter incrementing and nothing else.
test('a failed turn throws rather than returning an empty reply', () => {
  const stdout = [
    '{"type":"thread.started","thread_id":"t1"}',
    '{"type":"turn.failed","error":{"message":"The model is not supported with this account"}}',
  ].join('\n');
  assert.throws(() => codexEngine.parse(stdout), /not supported/);
});

test('a top-level error event throws too', () => {
  assert.throws(() => codexEngine.parse('{"type":"error","message":"boom"}'), /boom/);
});

test('a non-fatal error item does not throw when the turn completes', () => {
  const stdout = [
    '{"type":"item.completed","item":{"id":"i0","type":"error","message":"Model metadata not found; using fallback"}}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"fine"}}',
    '{"type":"turn.completed","usage":{"input_tokens":5,"cached_input_tokens":0,"output_tokens":1}}',
  ].join('\n');
  assert.equal(codexEngine.parse(stdout).text, 'fine');
});

test('a provider error wrapped in json is unwrapped to its message', () => {
  const nested = JSON.stringify({
    type: 'error', status: 400,
    error: { type: 'invalid_request_error', message: "The 'x' model is not supported", code: 'model_not_found' },
  });
  const stdout = `{"type":"turn.failed","error":{"message":${JSON.stringify(nested)}}}`;
  assert.throws(() => codexEngine.parse(stdout), (error: Error) => {
    assert.equal(error.message, "The 'x' model is not supported");
    return true;
  });
});

test('codex sandboxes read-only by default and workspace-write only when asked', () => {
  const read = codexEngine.argv({ prompt: 'hi', cwd: '/tmp/x', model: 'gpt-5-codex' });
  assert.deepEqual(read.slice(read.indexOf('--sandbox'), read.indexOf('--sandbox') + 2),
    ['--sandbox', 'read-only']);

  const write = codexEngine.argv({ prompt: 'hi', cwd: '/tmp/wt', model: 'gpt-5-codex', write: true });
  assert.deepEqual(write.slice(write.indexOf('--sandbox'), write.indexOf('--sandbox') + 2),
    ['--sandbox', 'workspace-write']);
  assert.deepEqual(write.slice(write.indexOf('-C'), write.indexOf('-C') + 2), ['-C', '/tmp/wt']);
  assert.ok(!write.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(!write.includes('resume'));
});
