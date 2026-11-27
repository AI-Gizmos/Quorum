/**
 * Reading a member's reply.
 *
 * Votes have to be tallied and mentions have to route turns, both out of a
 * CLI that emits prose. The contract in `prompt.ts` asks for a trailing
 * fenced json block; this module reads it.
 *
 * Non-compliance is routine rather than exceptional — a 120-word cap and
 * small models make a dropped block ordinary — so nothing here throws. A
 * failed parse costs the metadata, never the member's words.
 */

export type ReplyData = {
  mentions: string[];
  replyTo: number | null;
  vote: string | null;
};

export type ParsedReply = {
  prose: string;
  data: ReplyData | null;
};

/** Appended to the prompt on the single retry a turn is allowed. */
export const STRICTER_REPROMPT = [
  'Your previous reply did not end with the required json block, so the room',
  'could not read who you tagged or how you voted.',
  '',
  'Send the reply again. Keep the prose, and end it with exactly this, filled in:',
  '',
  '```json',
  '{"mentions": [], "replyTo": null, "vote": null}',
  '```',
  '',
  'Nothing after the closing fence.',
].join('\n');

/**
 * Appended on the single retry a turn is allowed when a vote was required
 * and none could be read.
 *
 * Separate copy from `STRICTER_REPROMPT` because the failure is different:
 * the block arrived, so repeating the whole format would be telling the
 * member off for something it got right. Only the vote field is restated.
 */
export const VOTE_REPROMPT = [
  'Your previous reply had the json block but no usable vote, so the room',
  'could not count you.',
  '',
  'Send the reply again. Keep the prose, and set "vote" to one of the poll',
  'options, spelled exactly as given — nothing else, and not null:',
  '',
  '```json',
  '{"mentions": [], "replyTo": null, "vote": "approve"}',
  '```',
  '',
  'Nothing after the closing fence.',
].join('\n');

const BLOCK = /```json\s*([\s\S]*?)```/g;

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/**
 * Validate a parsed block. A present key of the wrong type rejects the whole
 * block rather than being silently coerced: a misread vote is worse than a
 * missing one.
 */
function validate(parsed: unknown): ReplyData | null {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const raw = parsed as Record<string, unknown>;

  const mentions = raw.mentions === undefined ? [] : raw.mentions;
  if (!isStringArray(mentions)) return null;

  const replyTo = raw.replyTo === undefined || raw.replyTo === null ? null : raw.replyTo;
  if (replyTo !== null && typeof replyTo !== 'number') return null;

  const vote = raw.vote === undefined || raw.vote === null ? null : raw.vote;
  if (vote !== null && typeof vote !== 'string') return null;

  return { mentions, replyTo, vote };
}

/**
 * Split a raw reply into the prose the room displays and the metadata it
 * routes on. The last fenced block wins, so a member that quotes the format
 * mid-reply before answering does not confuse the parser.
 */
export function parseReply(raw: string): ParsedReply {
  const matches = [...raw.matchAll(BLOCK)];
  if (matches.length === 0) {
    return { prose: raw.trim(), data: null };
  }

  const last = matches[matches.length - 1]!;
  const prose = (raw.slice(0, last.index) + raw.slice(last.index + last[0].length)).trim();

  let data: ReplyData | null = null;
  try {
    data = validate(JSON.parse(last[1]!.trim()));
  } catch {
    data = null;
  }
  return { prose, data };
}
