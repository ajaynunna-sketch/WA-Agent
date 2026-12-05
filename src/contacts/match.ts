import { contactActivity, listContactRows } from '../db/repo.js';
import type { Db } from '../db/schema.js';
import { bareJid } from '../ingest/normalize.js';
import type { Profile } from '../profile/profile.js';

export interface Candidate {
  name: string; phone: string; lid: string | null; savedName: string | null; pushName: string | null; activity: number;
}

const DAY = 86_400_000;
const PN = '@s.whatsapp.net';

/** NFKD, strip marks, lowercase, non letters/digits -> space, collapse. */
export function normName(s: string): string {
  return s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function score(name: string, q: string, qWords: string[]): number {
  const n = normName(name);
  if (!n) return 0;
  if (n === q) return 3;
  const words = n.split(' ');
  const used = new Set<number>();
  const prefixAll = qWords.every((w) => {
    const i = words.findIndex((x, j) => !used.has(j) && x.startsWith(w));
    if (i < 0) return false;
    used.add(i);
    return true;
  });
  if (prefixAll) return 2;
  return n.includes(q) ? 1 : 0;
}

interface Person extends Candidate { keys: string[] }

/** Group stored rows into people: rows sharing an id, phone JID or LID are one person. */
function people(db: Db, since: number): Person[] {
  const rows = listContactRows(db);
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(x, r);
    return r;
  };
  const add = (x: string) => { if (!parent.has(x)) parent.set(x, x); };
  const union = (a: string, b: string) => { add(a); add(b); parent.set(find(a), find(b)); };
  const keysOf = (r: (typeof rows)[number]): string[] => {
    const ks = [r.id];
    if (r.phoneJid) ks.push(r.phoneJid);
    if (r.lid) ks.push(r.lid);
    return ks;
  };
  for (const r of rows) { const ks = keysOf(r); for (const k of ks) union(ks[0], k); }
  const activity = new Map(contactActivity(db, since).map((a) => [a.id, a.count]));
  const groups = new Map<string, typeof rows>();
  for (const r of rows) { const g = find(r.id); groups.set(g, [...(groups.get(g) ?? []), r]); }
  const out: Person[] = [];
  for (const g of groups.values()) {
    const keys = [...new Set(g.flatMap(keysOf))];
    const phoneJid = keys.find((k) => k.endsWith(PN));
    const lid = keys.find((k) => k.endsWith('@lid')) ?? null;
    const savedName = g.find((r) => r.savedName)?.savedName ?? null;
    const pushName = g.find((r) => r.pushName)?.pushName ?? null;
    const phone = phoneJid ? `+${phoneJid.slice(0, -PN.length)}` : '';
    out.push({
      name: savedName ?? pushName ?? phone, phone, lid, savedName, pushName,
      activity: keys.reduce((n, k) => n + (activity.get(k) ?? 0), 0), keys,
    });
  }
  return out;
}

const strip = ({ keys: _k, ...c }: Person): Candidate => c;
const byRank = (a: Person, b: Person): number =>
  Number(!!b.savedName) - Number(!!a.savedName) || b.activity - a.activity || a.name.localeCompare(b.name);

function scored(db: Db, query: string, now: number): { p: Person; s: number }[] {
  const q = normName(query);
  if ([...q].filter((ch) => ch !== ' ').length < 2) return [];
  const qWords = q.split(' ');
  const res: { p: Person; s: number }[] = [];
  for (const p of people(db, now - 30 * DAY)) {
    const s = Math.max(p.savedName ? score(p.savedName, q, qWords) : 0, p.pushName ? score(p.pushName, q, qWords) : 0);
    if (s > 0) res.push({ p, s });
  }
  return res.sort((a, b) => b.s - a.s || byRank(a.p, b.p));
}

export function findContacts(db: Db, query: string, now: number, limit = 5): Candidate[] {
  return scored(db, query, now).slice(0, limit).map((x) => strip(x.p));
}

/** Normalise a profile id/number ("+91…", "91…@s.whatsapp.net:3", "55@lid") to a bare key. */
function keyOf(s: string): string {
  const t = s.trim();
  if (t.includes('@')) return bareJid(t);
  const d = t.replace(/\D/g, '');
  return d ? `${d}${PN}` : '';
}

/**
 * Most active people over the last 30 days. `own` = the owner's own JIDs (phone and LID) to leave out; muted people
 * (profile.people labelled 'muted' and profile.muted) are left out too.
 */
export function topContacts(db: Db, profile: Profile, now: number, limit = 20, own: readonly string[] = []): Candidate[] {
  const skip = new Set<string>();
  for (const s of [...own, ...profile.muted]) skip.add(keyOf(s));
  for (const p of profile.people) {
    if (p.label !== 'muted') continue;
    skip.add(keyOf(p.phone));
    if (p.lid) skip.add(keyOf(p.lid));
  }
  skip.delete('');
  return people(db, now - 30 * DAY)
    .filter((p) => p.activity > 0 && !p.keys.some((k) => skip.has(k)))
    .sort((a, b) => b.activity - a.activity || byRank(a, b))
    .slice(0, limit).map(strip);
}

/** Give persona people that have no phone/LID the phone and LID of their one matching contact. */
export function linkPeople(db: Db, profile: Profile, now: number): { profile: Profile; linked: { name: string; to: Candidate }[] } {
  const linked: { name: string; to: Candidate }[] = [];
  const out = profile.people.map((p) => {
    if (p.phone || p.lid) return p;
    const all = scored(db, p.name, now);
    const q = normName(p.name);
    const exact = all.filter((x) => x.p.savedName && normName(x.p.savedName) === q);
    const pick = exact.length === 1 ? exact[0] : all.length === 1 ? all[0] : null;
    if (!pick || (!pick.p.phone && !pick.p.lid)) return p;
    const to = strip(pick.p);
    linked.push({ name: p.name, to });
    return { ...p, phone: to.phone, ...(to.lid ? { lid: to.lid } : {}) };
  });
  return { profile: { ...profile, people: out }, linked };
}

function prettyPhone(phone: string): string {
  const m = /^\+91(\d{5})(\d{5})$/.exec(phone);
  return m ? `+91 ${m[1]} ${m[2]}` : phone;
}

export function candidateLine(c: Candidate): string {
  return `${c.name} (${c.phone ? prettyPhone(c.phone) : 'number not shared'})`;
}
