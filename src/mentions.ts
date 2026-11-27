import type { Member } from './rooms.ts';

/** An `@` only opens a mention at the start of the text or after one of these. */
const OPENERS = /[\s([{<'"]/u;

/**
 * Find the friendly names tagged in a message.
 *
 * Takes the known names rather than relying on a token pattern, because a
 * friendly name may contain spaces, dots or non-ASCII characters — `@Ada
 * Lovelace` and `@Dr. Grim` are single mentions, and no regex over word
 * characters can recover them. Candidates are tried longest first so a
 * shorter name that prefixes a longer one cannot shadow it.
 *
 * Matching ignores case; the returned string is always the registry's
 * spelling. Each name appears at most once, in the order first tagged.
 */
export function parseMentions(text: string, known: string[]): string[] {
  const candidates = [...known].sort((a, b) => b.length - a.length);
  const lowered = text.toLowerCase();
  const found: string[] = [];

  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '@') continue;
    if (i > 0 && !OPENERS.test(text[i - 1]!)) continue;
    for (const name of candidates) {
      if (!lowered.startsWith(name.toLowerCase(), i + 1)) continue;
      if (!found.includes(name)) found.push(name);
      i += name.length;
      break;
    }
  }
  return found;
}

/**
 * Split tagged names into the members of this room and the rest.
 *
 * Unknown names are returned rather than discarded: a tag that matches
 * nobody has to reach the human as a notice, because silence is
 * indistinguishable from a member choosing not to answer.
 */
export function resolveMentions(
  names: string[],
  members: Member[],
): { resolved: Member[]; unknown: string[] } {
  const byName = new Map(members.map(m => [m.name.toLowerCase(), m]));
  const resolved: Member[] = [];
  const unknown: string[] = [];

  for (const name of names) {
    const member = byName.get(name.toLowerCase());
    if (member) {
      if (!resolved.includes(member)) resolved.push(member);
    } else if (!unknown.includes(name)) {
      unknown.push(name);
    }
  }
  return { resolved, unknown };
}

/** An `@` followed by anything that could be the start of a name. */
const RAW_TAG = /(?:^|[\s([{<'"])@([^\s@,.;:!?()[\]{}<>'"]+)/gu;

/**
 * Tags in a message that match no known name.
 *
 * `parseMentions` returns only names it was told about, so a misspelled or
 * non-member tag is invisible to it by construction. The human has to learn
 * that `@Nadai` reached nobody, because silence is indistinguishable from a
 * member choosing not to answer.
 */
export function unknownMentions(text: string, known: string[]): string[] {
  const matched = parseMentions(text, known).map(name => name.toLowerCase());
  const unknown: string[] = [];
  for (const match of text.matchAll(RAW_TAG)) {
    const token = match[1]!;
    const lowered = token.toLowerCase();
    if (matched.some(name => name.startsWith(lowered))) continue;
    if (!unknown.includes(token)) unknown.push(token);
  }
  return unknown;
}
