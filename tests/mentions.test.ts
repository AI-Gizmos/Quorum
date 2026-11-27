import { test } from 'node:test';
import assert from 'node:assert';
import type { Member } from '../src/rooms.ts';
import { parseMentions, resolveMentions } from '../src/mentions.ts';

function member(name: string): Member {
  return { agentId: 1, name, engine: 'claude', model: 'sonnet-5-5', persona: null, role: 'member' };
}

test('plain mentions parse and resolve', () => {
  const known = ['Nadia', 'gpt-5-codex'];
  assert.deepEqual(parseMentions('@Nadia and @gpt-5-codex, thoughts?', known),
    ['Nadia', 'gpt-5-codex']);
});

// Review Focus 2
test('names with a space, punctuation or non-ASCII characters still match', () => {
  const known = ['Dr. Grim', 'Ada Lovelace', 'Ωmega'];
  assert.deepEqual(parseMentions('@Ada Lovelace what about @Dr. Grim and @Ωmega?', known).sort(),
    ['Ada Lovelace', 'Dr. Grim', 'Ωmega']);
});

// Review Focus 2
test('a longer name is not shadowed by a shorter one that prefixes it', () => {
  assert.deepEqual(parseMentions('@Ada Lovelace please', ['Ada', 'Ada Lovelace']),
    ['Ada Lovelace']);
});

test('an email address is not a mention', () => {
  assert.deepEqual(parseMentions('mail me at dillan@example.com', ['example']), []);
});

test('a mention at the start of the text, and one in brackets, both count', () => {
  assert.deepEqual(parseMentions('@Nadia hi', ['Nadia']), ['Nadia']);
  assert.deepEqual(parseMentions('(@Nadia) hi', ['Nadia']), ['Nadia']);
});

test('matching is case-insensitive but returns the registry spelling, once', () => {
  assert.deepEqual(parseMentions('@nadia and @NADIA again', ['Nadia']), ['Nadia']);
});

// Review Focus 3
test('a mention outside the room is reported as unknown, not dropped', () => {
  const members = [member('Nadia')];
  const out = resolveMentions(['Nadia', 'Ada'], members);
  assert.deepEqual(out.resolved.map(m => m.name), ['Nadia']);
  assert.deepEqual(out.unknown, ['Ada']);
});

test('resolveMentions is case-insensitive and never repeats a member', () => {
  const out = resolveMentions(['nadia', 'Nadia'], [member('Nadia')]);
  assert.equal(out.resolved.length, 1);
  assert.deepEqual(out.unknown, []);
});

// Review Focus 3
test('unknownMentions finds tags that match nobody, and ignores ones that do', async () => {
  const { unknownMentions } = await import('../src/mentions.ts');
  assert.deepEqual(unknownMentions('@Nadia and @Nobody', ['Nadia']), ['Nobody']);
  assert.deepEqual(unknownMentions('@Ada Lovelace hi', ['Ada Lovelace']), []);
  assert.deepEqual(unknownMentions('mail dillan@example.com', ['Nadia']), []);
});
