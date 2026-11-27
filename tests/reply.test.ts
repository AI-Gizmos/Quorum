import { test } from 'node:test';
import assert from 'node:assert';
import { parseReply, STRICTER_REPROMPT } from '../src/reply.ts';

test('the trailing json block is parsed and stripped from the prose', () => {
  const r = parseReply('Looks good to me.\n\n```json\n{"mentions":["Ada"],"replyTo":4,"vote":null}\n```');
  assert.equal(r.prose, 'Looks good to me.');
  assert.deepEqual(r.data, { mentions: ['Ada'], replyTo: 4, vote: null });
});

// Review Focus 4
test('a missing or malformed block yields null data and keeps the prose intact', () => {
  assert.equal(parseReply('Just prose.').data, null);
  assert.equal(parseReply('Just prose.').prose, 'Just prose.');
  const bad = parseReply('Prose.\n\n```json\n{"mentions": [oops}\n```');
  assert.equal(bad.data, null);
  assert.equal(bad.prose, 'Prose.');
});

test('missing keys default rather than throw, and a non-array mentions is rejected', () => {
  assert.deepEqual(parseReply('x\n\n```json\n{}\n```').data,
    { mentions: [], replyTo: null, vote: null });
  assert.equal(parseReply('x\n\n```json\n{"mentions":"Ada"}\n```').data, null);
});

// Review Focus 4
test('a block quoted mid-reply does not beat the real trailing one', () => {
  const raw = [
    'I would write it like this:',
    '',
    '```json',
    '{"mentions":["Wrong"]}',
    '```',
    '',
    'Anyway, here is my answer.',
    '',
    '```json',
    '{"mentions":["Right"]}',
    '```',
  ].join('\n');
  const r = parseReply(raw);
  assert.deepEqual(r.data!.mentions, ['Right']);
  assert.ok(r.prose.includes('Anyway, here is my answer.'));
});

test('a vote is carried through as a string', () => {
  assert.equal(parseReply('ok\n\n```json\n{"vote":"APPROVE"}\n```').data!.vote, 'APPROVE');
});

test('parseReply never throws, whatever it is given', () => {
  for (const raw of ['', '```json', '```json\n```', '```json\nnull\n```', '```json\n[]\n```']) {
    assert.doesNotThrow(() => parseReply(raw));
  }
  assert.equal(parseReply('```json\nnull\n```').data, null);
  assert.equal(parseReply('```json\n[]\n```').data, null);
});

test('the retry copy restates the block requirement with an example', () => {
  assert.ok(/```json/.test(STRICTER_REPROMPT));
  assert.ok(/"mentions"/.test(STRICTER_REPROMPT));
});
