// "Who's who": the people the owner chatted with most this month, numbered, so they can be tagged by number
// ("1 and 3 are team, 1 designer, 3 SEO; 2 is a client"). Sent at the end of onboarding and on request.
// The list is kept as a pending action for 24 hours, or until another pending question replaces it; once an answer to
// it has been applied, for 30 more minutes at most.
import { commit, logUndoEntry, type CommandDeps, type UndoOp } from '../commands/commands.js';
import { clearPendingActions, insertPendingAction, latestPendingAction, updatePendingAction } from '../db/repo.js';
import type { Db } from '../db/schema.js';
import type { ContactLabelT, Profile } from '../profile/profile.js';
import { isPerson, tagPicks, type Pick } from './assign.js';
import { candidateLine, linkPeople, topContacts, type Candidate } from './match.js';
import { KNOWN_ROLES, LABEL_WORDS, labelAndRole, roleLabel } from './parse-assignment.js';

type Deps = CommandDeps & { now: number };

export const WHO_INSTRUCTION = 'Reply like: "1 and 3 are team, 1 designer, 3 SEO; 2 is a client; 4 family". Or say "skip".';
export const NO_CONTACTS = 'I haven\'t seen any contact names yet — they arrive a few minutes after linking. Say "who\'s who" later.';
export const WHO_SKIPPED = 'OK — say "who\'s who" any time to see the list again.';
const HEADER = "Who's who — the people you chatted with most in the last 30 days:";
export const WHO_UNREADABLE = `I couldn't read that. ${WHO_INSTRUCTION}`;
const MAX_ENTRIES = 20;
const LIST_TTL_MS = 24 * 3_600_000;
/** After the first applied answer the list's numbers stay the owner's for this long, then go back to the digest. */
const AFTER_ANSWER_TTL_MS = 30 * 60_000;

interface PeopleList { kind: 'people_list'; entries: Candidate[]; appliedAt?: number }
export interface WhoClause { numbers: number[]; label: ContactLabelT | null; role?: string }

/** Words about digest items, never a person's role ("2 done", "3 urgent"). */
const ITEM_WORDS = new Set([
  'done', 'handled', 'finished', 'replied', 'closed', 'urgent', 'spam', 'important', 'ignore', 'ignored', 'pending',
  'show', 'open', 'details', 'detail', 'delete', 'remove', 'mute', 'muted', 'track', 'untrack',
]);
/** "3 is not a lead", "2 isn't a client", "1 is no longer a client": about a digest item, never an answer to the list. */
const NEGATION = new Set(['not', 'isn', 'aren', 'no', 'never', 'nahi', 'nope']);
const SKIP = /^(?:skip|skip it|skip for now|skip this|later|not now|no thanks)$/i;
const NUMBERS = /^#?\d{1,3}(?:\s+#?\d{1,3})*$/;

/** "skip", "later", "not now". */
export const isSkip = (text: string): boolean => SKIP.test(text.trim().replace(/[.!]+$/, '').replace(/\s+/g, ' '));

/**
 * Looks like an attempt to answer the list ("7 is a client", "2 is a liar"): is/are, a label word or a known role,
 * and no digest-item word ("3 is done"). Anything else ("9am digest please", "2 days ago Sharma asked…") is not.
 */
function attemptedAssignment(text: string): boolean {
  const words = text.toLowerCase().match(/[\p{L}]+/gu) ?? [];
  if (words.some((w) => ITEM_WORDS.has(w) || NEGATION.has(w))) return false;
  return words.some((w) => w === 'is' || w === 'are' || Object.hasOwn(LABEL_WORDS, w) || KNOWN_ROLES.has(w));
}

const numbersIn = (s: string): number[] => s.split(/\s+/).map((x) => Number(x.replace('#', '')));

/** One clause: "3 are team", "1 designer", "2 is a client", "5 is my sister". Null when it isn't one. */
function clause(part: string): { numbers: number[]; label: ContactLabelT | null; role?: string } | null {
  const m = /^(#?\d{1,3}(?:\s+#?\d{1,3})*)\s+(.+)$/.exec(part);
  if (!m) return null;
  let rest = m[2]!.replace(/\s+(?:now|too|also|pls|plz|please)$/i, '');
  const verb = /^(?:is|are)\s+/i.exec(rest);
  if (verb) rest = rest.slice(verb[0].length);
  const det = /^(?:(?:in|on|part of|from|of|my|our|the|a|an)\s+)+/i.exec(rest);
  if (det) rest = rest.slice(det[0].length);
  const d = labelAndRole(rest);
  if (!d) return null;
  if (d.role) {
    const words = d.role.toLowerCase().split(' ');
    if (words.some((w) => ITEM_WORDS.has(w))) return null;
    // "2 is X" names only a label. An open-ended role needs "my"/"our" ("1 is my site engineer"); otherwise ("1 designer",
    // "2 is a designer") only known roles and family words count, so "2 days ago" or "1 paid" is not a role.
    if (verb && !det) return null;
    if (!(det && /\b(?:my|our)\b/i.test(det[0])) && !words.every((w) => KNOWN_ROLES.has(w))) return null;
  }
  return { numbers: numbersIn(m[1]!), label: d.label, ...(d.role ? { role: d.role } : {}) };
}

/**
 * Reads an answer to the who's who list, clause by clause: "1 and 3 are team, 1 designer, 3 SEO; 2 is a client; 4 family".
 * Null when any part can't be read plainly, or names a number outside 1..max.
 */
export function parseWhoAnswer(text: string, max: number): WhoClause[] | null {
  const t = text.trim().replace(/[ \t]+/g, ' ').replace(/[!.]+$/, '');
  if (!t || t.includes('?') || !/^#?\d/.test(t)) return null;
  const parts = t.split(/\s*[;,\n]\s*|\.\s+|\s+(?:and|&)\s+|\s*&\s*/i).map((x) => x.trim()).filter(Boolean);
  const out: WhoClause[] = [];
  let carry: number[] = [];
  for (const part of parts) {
    if (NUMBERS.test(part)) { carry.push(...numbersIn(part)); continue; }
    const c = clause(part);
    if (!c) return null;
    out.push({ ...c, numbers: [...new Set([...carry, ...c.numbers])] });
    carry = [];
  }
  if (carry.length || out.length === 0) return null;
  if (out.some((c) => c.numbers.some((n) => !Number.isInteger(n) || n < 1 || n > max))) return null;
  return out;
}

/**
 * The current people list, if one was shown in the last 24 hours, nothing has replaced it and no answer to it was
 * applied more than 30 minutes ago.
 */
export function freshPeopleList(db: Db, now: number): { id: number; createdAt: number; entries: Candidate[]; appliedAt?: number } | null {
  const row = latestPendingAction<Partial<PeopleList>>(db);
  if (!row || row.payload.kind !== 'people_list' || !Array.isArray(row.payload.entries)) return null;
  if (now - row.createdAt > LIST_TTL_MS) return null;
  const { appliedAt } = row.payload;
  if (typeof appliedAt === 'number' && now - appliedAt > AFTER_ANSWER_TTL_MS) return null;
  return { id: row.id, createdAt: row.createdAt, entries: row.payload.entries, ...(typeof appliedAt === 'number' ? { appliedAt } : {}) };
}

const tagOf = (p: Profile, c: Candidate): string => {
  const x = p.people.find((y) => isPerson(y, c));
  return x ? ` — ${[x.label, x.role].filter(Boolean).join(', ')}` : '';
};

/**
 * Links persona people to contacts (one undo entry), then shows the numbered list (and stores it); `count` 0 when
 * there is no one.
 */
export function whosWho(deps: Deps): { text: string; count: number } {
  const { db, now } = deps;
  const before = deps.getProfile();
  const { profile, linked } = linkPeople(db, before, now);
  if (linked.length) {
    const ops: UndoOp[] = profile.people
      .map((added, i) => ({ added, prev: before.people[i]! }))
      .filter(({ added, prev }) => added !== prev)
      .map(({ added, prev }) => ({ k: 'person', added, removed: [prev] }));
    logUndoEntry(deps, now, { ops });
    commit(deps, profile);
  }
  const matched = linked.length ? `I matched: ${linked.map((l) => `${l.name} → ${candidateLine(l.to)}`).join(', ')}` : '';
  // A person with neither a name nor a number can't be told apart; one with no number or LID can't be tagged.
  const entries = topContacts(db, profile, now, MAX_ENTRIES * 2)
    .filter((c) => (c.name || c.phone) && (c.phone || c.lid))
    .slice(0, MAX_ENTRIES);
  if (entries.length === 0) return { text: [matched, NO_CONTACTS].filter(Boolean).join('\n\n'), count: 0 };
  clearPendingActions(db);
  insertPendingAction(db, now, { kind: 'people_list', entries } satisfies PeopleList);
  const lines = entries.map((c, i) => `${i + 1}. ${candidateLine(c)}${tagOf(profile, c)}`);
  return { text: [matched, `${HEADER}\n${lines.join('\n')}`, WHO_INSTRUCTION].filter(Boolean).join('\n\n'), count: entries.length };
}

export function showWhosWho(deps: Deps): string {
  return whosWho(deps).text;
}

/**
 * Acts on an answer to the fresh people list: tags everyone named in one undo entry (`tagged`), or, for a reply
 * that starts with a number but can't be read, asks again. Null when there is no fresh list or no answer to it.
 */
export function readWhoAnswer(deps: CommandDeps, text: string, now: number): { reply: string; tagged: boolean } | null {
  const list = freshPeopleList(deps.db, now);
  if (!list) return null;
  const max = list.entries.length;
  const parsed = parseWhoAnswer(text, max);
  if (!parsed) {
    if (!/^\s*#?\d/.test(text) || text.includes('?') || !attemptedAssignment(text)) return null;
    const outside = (text.match(/\d+/g) ?? []).map(Number).some((n) => n < 1 || n > max);
    if (!outside) return { reply: WHO_UNREADABLE, tagged: false };
    const range = max === 1 ? 'The list has only one person, number 1.' : `The list goes from 1 to ${max}.`;
    return { reply: `${range} ${WHO_INSTRUCTION}`, tagged: false };
  }
  const byNumber = new Map<number, { label: ContactLabelT | null; role?: string }>();
  for (const c of parsed) {
    for (const n of c.numbers) {
      const cur = byNumber.get(n) ?? { label: null };
      if (c.label) cur.label = c.label;
      if (c.role) cur.role = c.role;
      byNumber.set(n, cur);
    }
  }
  const picks: Pick[] = [...byNumber].map(([n, x]) => ({
    c: list.entries[n - 1]!,
    // A role with no label: family for family words ("sister"), other for business roles ("supplier"), else team.
    label: x.label ?? roleLabel(x.role!),
    ...(x.role ? { role: x.role } : {}),
  }));
  const reply = tagPicks({ ...deps, now }, picks);
  // The list's numbers stay the owner's for a while after an answer ("2 is a client", then "3 is family"), not all day.
  if (list.appliedAt === undefined) {
    updatePendingAction(deps.db, list.id, { kind: 'people_list', entries: list.entries, appliedAt: now } satisfies PeopleList);
  }
  return { reply, tagged: true };
}

export function applyWhoAnswer(deps: CommandDeps, text: string, now: number): string | null {
  return readWhoAnswer(deps, text, now)?.reply ?? null;
}
