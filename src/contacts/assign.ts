// "Ravi and Suresh are my team": each name is resolved against the saved contacts and tagged with that
// contact's own phone and/or LID (never an invented number). A name that matches several contacts is asked
// about ("Which Ravi?"), and so is one that matches only by word starts ("Ravi" → "Ravindra Kumar": "Did you mean
// …?"); one that matches none asks for the number.
import { commit, logUndoEntry, type CommandDeps, type UndoOp } from '../commands/commands.js';
import { askClarification, type ClarifyOption } from '../conversation/clarify.js';
import { LABEL_Q, NAME_Q, PHONE_Q, andList } from '../conversation/intent-params.js';
import type { OwnerAction } from '../conversation/types.js';
import type { ContactLabelT, Profile } from '../profile/profile.js';
import { candidateLine, normName, rankContacts, type Candidate } from './match.js';
import { roleLabel, type Assignment } from './parse-assignment.js';

export { parseAssignment, roleLabel, type Assignment } from './parse-assignment.js';

type Deps = CommandDeps & { now: number };
type Person = Profile['people'][number];
type TagContact = Extract<OwnerAction, { t: 'tag_contact' }>;
export interface Pick { c: Candidate; label: ContactLabelT; role?: string }

/** At most this many contacts are offered for "Which Ravi?". */
const MAX_OPTIONS = 5;

const digits = (s: string): string => s.replace(/\D/g, '');
/** Same number, with or without the country code (>= 10 digit suffix match); never for an empty number. */
const samePhone = (a: string, b: string): boolean =>
  a !== '' && b !== '' && (a === b || (Math.min(a.length, b.length) >= 10 && (a.endsWith(b) || b.endsWith(a))));
/** The profile person `x` is contact `c` (same number, or same LID). */
export const isPerson = (x: Person, c: Candidate): boolean => samePhone(digits(x.phone), digits(c.phone)) || (!!c.lid && x.lid === c.lid);
const keyOf = (c: Candidate): string => c.phone || c.lid || c.name;

const line = (p: Pick): string => `• ${candidateLine(p.c)} — ${[p.label, p.role].filter(Boolean).join(', ')}`;
const done = (picks: Pick[]): string => `Tagged:\n${picks.map(line).join('\n')}\nSay "undo" to take it back.`;

/** Tags every pick in ONE undo entry and returns the confirmation listing each. */
export function tagPicks(deps: Deps, picks: Pick[]): string {
  tagAll(deps, picks);
  return done(picks);
}

/** Tags every pick in ONE undo entry, replacing any earlier tag of the same person (keeping its notes). */
function tagAll(deps: Deps, picks: Pick[]): void {
  let p = deps.getProfile();
  const ops: UndoOp[] = [];
  for (const { c, label, role } of picks) {
    const removed = p.people.filter((x) => isPerson(x, c));
    const prev = removed[0];
    const keptRole = role ?? (prev?.label === label ? prev.role : undefined);
    const added: Person = {
      name: c.name, phone: c.phone, ...(c.lid ? { lid: c.lid } : {}), label,
      ...(keptRole ? { role: keptRole } : {}), ...(prev?.notes ? { notes: prev.notes } : {}),
    };
    ops.push({ k: 'person', added, removed });
    p = { ...p, people: [...p.people.filter((x) => !removed.includes(x)), added] };
  }
  logUndoEntry(deps, deps.now, { ops });
  commit(deps, p);
}

/** Tags one resolved contact (the answer to "Which Ravi?"). Undoable. */
export function tagContact(deps: Deps, a: TagContact): string {
  const pick: Pick = {
    c: { name: a.name, phone: a.phone, lid: a.lid, savedName: null, pushName: null, activity: 0 },
    label: a.label, ...(a.role ? { role: a.role } : {}),
  };
  return tagPicks(deps, [pick]);
}

/**
 * Resolves each name against the saved contacts and tags all unique matches in one undo entry. The first
 * ambiguous name is asked about ("Which Ravi?", options are tag_contact actions); other ambiguous names and
 * names with no match are mentioned in the same reply.
 */
export function assignPeople(deps: Deps, a: Assignment): string {
  const seen = new Set<string>();
  const people = a.people
    .map((p) => ({ ...p, name: p.name.trim() }))
    .filter((p) => { const k = normName(p.name); if (!k || seen.has(k)) return false; seen.add(k); return true; });
  if (people.length === 0) return NAME_Q;
  const labelled = people.map((p) => ({ ...p, label: a.label ?? (p.role ? roleLabel(p.role) : null) }));
  if (labelled.some((p) => !p.label)) return LABEL_Q;

  const picks: Pick[] = [];
  const ambiguous: { name: string; picks: Pick[] }[] = [];
  const unknown: string[] = [];
  for (const p of labelled) {
    const label = p.label!;
    const asPick = (c: Candidate): Pick => ({ c, label, ...(p.role ? { role: p.role } : {}) });
    const ranked = rankContacts(deps.db, p.name, deps.now, MAX_OPTIONS).filter((x) => x.c.phone || x.c.lid);
    const cands = ranked.map((x) => x.c);
    const q = normName(p.name);
    // Only a saved name counts as exact, and only for a full name: "Ravi" with several matches is always asked.
    const exact = q.includes(' ') ? cands.filter((c) => c.savedName && normName(c.savedName) === q) : [];
    // A lone match by word starts only ("Ravi" → "Ravindra Kumar") is asked about, never picked.
    const one = ranked.length === 1 && ranked[0]!.score >= 2 ? cands[0] : exact.length === 1 ? exact[0] : undefined;
    if (one) { if (!picks.some((x) => keyOf(x.c) === keyOf(one))) picks.push(asPick(one)); }
    else if (cands.length) ambiguous.push({ name: p.name, picks: cands.map(asPick) });
    else unknown.push(p.name);
  }

  const parts: string[] = [];
  if (picks.length) parts.push(tagPicks(deps, picks));
  if (unknown.length) parts.push(`I couldn't find ${andList(unknown)} in your contacts. ${PHONE_Q}`);
  const [first, ...rest] = ambiguous;
  if (rest.length) {
    parts.push(`I'm not sure which contact ${andList(rest.map((r) => r.name))} ${rest.length === 1 ? 'is' : 'are'} either — after this, send the full name as saved in your phone.`);
  }
  if (first) {
    const options: ClarifyOption[] = first.picks.map(({ c, label, role }) => ({
      label: candidateLine(c),
      action: { t: 'tag_contact', name: c.name, phone: c.phone, lid: c.lid, label, ...(role ? { role } : {}) },
    }));
    const [only] = first.picks;
    if (first.picks.length === 1 && only) {
      const question = `Did you mean ${candidateLine(only.c)}?`;
      askClarification(deps.db, deps.now, question, options, 1);
      parts.push(`${question} Reply "yes" to tag them, or send the full name as saved in your phone.`);
    } else {
      parts.push(askClarification(deps.db, deps.now, `Which ${first.name}?`, options, MAX_OPTIONS));
    }
  }
  return parts.join('\n\n');
}
