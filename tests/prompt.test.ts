import { test } from 'node:test';
import assert from 'node:assert';
import type { Member } from '../src/rooms.ts';
import type { Message } from '../src/transcript.ts';
import { buildPrompt, REPLY_CONTRACT } from '../src/prompt.ts';

function member(name: string, persona: string | null = null): Member {
  return { agentId: 1, name, engine: 'claude', model: 'sonnet-5-5', persona, role: 'member' };
}

let nextId = 1;
function msg(author: string, text: string): Message {
  return { id: nextId++, roomId: 1, author, text, replyTo: null, createdAt: '2026-11-27T00:00:00Z' };
}

test('a prompt carries the contract, the persona, the unseen messages and the instruction', () => {
  const p = buildPrompt({
    member: member('Nadia', 'You care about entropy maths.'),
    since: [msg('dillan', 'look at this'), msg('Ada', 'seems fine')],
    summary: 'Earlier: the room agreed on scope.',
    artifact: 'diff --git a/x b/x',
    instruction: 'Review this diff.',
  });
  assert.ok(p.includes(REPLY_CONTRACT));
  assert.ok(p.includes('You care about entropy maths.'));
  assert.ok(p.includes('@dillan: look at this'));
  assert.ok(p.includes('@Ada: seems fine'));
  assert.ok(p.includes('Earlier: the room agreed on scope.'));
  assert.ok(p.includes('diff --git a/x b/x'));
  assert.ok(p.trimEnd().endsWith('Review this diff.'));
});

test('the whole history never travels: omitted sections leave no empty headings', () => {
  const p = buildPrompt({ member: member('Nadia'), since: [], summary: null,
    artifact: null, instruction: 'Say hello.' });
  assert.ok(!/SUMMARY|ARTIFACT|NEW MESSAGES/.test(p));
});

test('the contract fixes the two things later tasks parse', () => {
  assert.ok(/120 words/.test(REPLY_CONTRACT));
  assert.ok(/```json/.test(REPLY_CONTRACT));
  assert.ok(/"mentions"/.test(REPLY_CONTRACT));
});

test('the member is told its own name, so it can tell itself apart', () => {
  assert.ok(buildPrompt({ member: member('Nadia'), since: [], summary: null,
    artifact: null, instruction: 'go' }).includes('Nadia'));
});
