import type { Member } from './rooms.ts';
import type { Message } from './transcript.ts';

/**
 * The fixed contract every member is given, every turn.
 *
 * Two clauses here are load-bearing rather than stylistic. The 120-word cap
 * is a budget mechanism: short replies are why replaying the room stays flat
 * at roughly one turn's worth of tokens however long the room runs. The
 * trailing fenced block is what `parseReply` reads to route mentions and
 * tally votes, so its shape is stated with a literal example.
 *
 * It deliberately avoids the words this module uses as section headings, so
 * that an omitted section leaves no trace in the prompt.
 */
export const REPLY_CONTRACT = [
  'You are one member of a project chat room. Other members are AI agents and a human.',
  'They can all read what you write.',
  '',
  'Reply the way you would in a chat: at most 120 words, no headings, no preamble,',
  'no restating the question. Say the useful thing and stop.',
  '',
  'You may tag another member with @their-name to bring them in. Only tag someone if',
  'you actually want them to answer, because every tag costs that member a turn.',
  '',
  'Prefer the material you were given over going and reading files. Read only what you',
  'genuinely cannot judge without.',
  '',
  'End your reply with a fenced json block, exactly this shape:',
  '',
  '```json',
  '{"mentions": [], "replyTo": null, "vote": null}',
  '```',
  '',
  'Put the names you tagged in "mentions". Put the id of the message you are answering',
  'in "replyTo", or null. Leave "vote" null unless you were asked to vote.',
].join('\n');

const SEPARATOR = '\n\n---\n\n';

/**
 * Assemble one member's turn.
 *
 * Carries what that member has not yet seen plus a rolling summary of what
 * came before — never the whole history. That is what keeps a long room
 * affordable, and it is only possible because a turn is a fresh process with
 * no memory of its own.
 */
export function buildPrompt(input: {
  member: Member;
  since: Message[];
  summary: string | null;
  artifact: string | null;
  instruction: string;
}): string {
  const sections: string[] = [REPLY_CONTRACT];

  sections.push(`You are @${input.member.name} in this room.`);

  if (input.member.persona && input.member.persona.trim() !== '') {
    sections.push(input.member.persona.trim());
  }
  if (input.summary && input.summary.trim() !== '') {
    sections.push(`ROOM SUMMARY SO FAR\n\n${input.summary.trim()}`);
  }
  if (input.artifact && input.artifact.trim() !== '') {
    sections.push(`ARTIFACT UNDER DISCUSSION\n\n${input.artifact.trim()}`);
  }
  if (input.since.length > 0) {
    const rendered = input.since.map(m => `@${m.author}: ${m.text}`).join('\n\n');
    sections.push(`NEW MESSAGES SINCE YOUR LAST TURN\n\n${rendered}`);
  }
  sections.push(input.instruction);

  return sections.join(SEPARATOR);
}
