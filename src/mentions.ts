import type { Member } from './rooms.ts';

/**
 * Characters that can be part of a name-like token.
 *
 * An `@` opens a mention unless one of these precedes it — that is what keeps
 * `dillan@example.com` from being a tag, while still allowing `@Nadia,@Ada`,
 * `cc: @Nadia;@Ada` and `(@Nadia)`, all of which are ordinary typing.
 */
const NAME_ISH = /[\p{L}\p{N}._-]/u;

/** A matched name must not run straight into more letters or digits. */
const WORD_CHAR = /[\p{L}\p{N}]/u;

/** A bare tag token, used only to spot tags that match nobody. */
const RAW_TAG = /@([\p{L}\p{N}._-]+)/gu;

type Hit = { name: string; at: number };

function opensMention(previous: string | undefined): boolean {
  return previous === undefined || !NAME_ISH.test(previous);
}

function endsCleanly(next: string | undefined): boolean {
  return next === undefined || !WORD_CHAR.test(next);
}

/**
 * Find tags in a message, with the position of each.
 *
 * Candidates are tried longest first so a shorter name cannot shadow a longer
 * one, and a match must end on a non-word character so a registered `Ada`
 * does not fire on `@Adaline`.
 */
function scan(text: string, known: string[]): Hit[] {
  const candidates = [...known].sort((a, b) => b.length - a.length);
  const lowered = text.toLowerCase();
  const hits: Hit[] = [];

  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '@') continue;
    if (!opensMention(text[i - 1])) continue;
    for (const name of candidates) {
      if (!lowered.startsWith(name.toLowerCase(), i + 1)) continue;
      if (!endsCleanly(text[i + 1 + name.length])) continue;
      hits.push({ name, at: i });
      i += name.length;
      break;
    }
  }
  return hits;
}

/**
 * The friendly names tagged in a message, in the order first tagged, each
 * once, spelled the way the registry spells them.
 *
 * Takes the known names rather than relying on a token pattern, because a
 * friendly name may contain spaces, dots or non-ASCII characters — `@Ada
 * Lovelace` and `@Dr. Grim` are single mentions and no word-character regex
 * can recover them.
 */
export function parseMentions(text: string, known: string[]): string[] {
  const found: string[] = [];
  for (const hit of scan(text, known)) {
    if (!found.includes(hit.name)) found.push(hit.name);
  }
  return found;
}

/**
 * Tags that match no known name.
 *
 * Judged by position rather than by prefix: a tag only counts as known if it
 * is where a name actually matched. Otherwise `@Na` alongside a real `@Nadia`
 * would be waved through as recognised, and reach nobody in silence.
 */
export function unknownMentions(text: string, known: string[]): string[] {
  const consumed = new Set(scan(text, known).map(hit => hit.at));
  const unknown: string[] = [];

  for (const match of text.matchAll(RAW_TAG)) {
    const at = match.index!;
    if (consumed.has(at)) continue;
    if (!opensMention(text[at - 1])) continue;
    const token = match[1]!;
    if (!unknown.includes(token)) unknown.push(token);
  }
  return unknown;
}

/**
 * Split tagged names into the members of this room and the rest.
 *
 * Unknown names are returned rather than discarded: a tag that matches nobody
 * has to reach the human, because silence is indistinguishable from a member
 * choosing not to answer.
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
