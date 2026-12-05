import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { bareJid } from '../ingest/normalize.js';

export const MAX_TRACKED_GROUPS = 15;

export const ContactLabel = z.enum(['client', 'lead', 'vip', 'team', 'family', 'muted', 'other']);
export type ContactLabelT = z.infer<typeof ContactLabel>;

/** Marks a rule or person that came from expanding the persona (replaced when the persona is re-expanded). */
const Source = z.enum(['persona']).optional();

const ProfileObject = z.object({
  onboarding: z.enum(['pending', 'done']).default('pending'),
  onboardingStep: z.number().int().nonnegative().default(0),
  trial: z.boolean().default(true),
  paused: z.boolean().default(false),
  timezone: z.string().default('Asia/Kolkata'),
  about: z.string().default(''),
  persona: z.string().default(''),
  personaStage: z.enum(['none', 'need_persona', 'confirm', 'groups', 'people', 'done']).default('none'),
  people: z.array(z.object({
    name: z.string(), phone: z.string(), label: ContactLabel, notes: z.string().optional(), source: Source,
    lid: z.string().optional(), role: z.string().optional(),
  })).default([]),
  trackedGroups: z.array(z.object({
    jid: z.string(), name: z.string(), client: z.string(), purpose: z.string(),
  })).max(MAX_TRACKED_GROUPS).default([]),
  definitions: z.object({
    lead: z.string().default(''), urgent: z.string().default(''), ignore: z.string().default(''),
  }).default({ lead: '', urgent: '', ignore: '' }),
  muted: z.array(z.string()).default([]),
  digest: z.object({
    times: z.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)).default(['08:30', '20:30']),
    maxLength: z.enum(['short', 'medium', 'long']).default('medium'),
    tone: z.string().default('concise and friendly'),
  }).default({ times: ['08:30', '20:30'], maxLength: 'medium', tone: 'concise and friendly' }),
  staleAfterDays: z.number().positive().default(7),
  rules: z.array(z.object({ id: z.number().int(), text: z.string(), createdAt: z.string(), source: Source })).default([]),
  nextRuleId: z.number().int().positive().optional(),
  nextExampleId: z.number().int().positive().optional(),
  examples: z.array(z.object({
    id: z.number().int(), excerpt: z.string(), label: z.string(), createdAt: z.string(),
  })).default([]),
});

const maxId = (xs: { id: number }[]): number => xs.reduce((m, x) => Math.max(m, x.id), 0);

export const ProfileSchema = ProfileObject
  .superRefine((p, ctx) => {
    for (const k of ['rules', 'examples'] as const) {
      const seen = new Set<number>();
      for (const x of p[k]) {
        if (seen.has(x.id)) ctx.addIssue({ code: 'custom', path: [k], message: `duplicate ${k} id ${x.id}` });
        seen.add(x.id);
      }
    }
  })
  .transform((p) => ({
    ...p,
    nextRuleId: Math.max(p.nextRuleId ?? 1, maxId(p.rules) + 1),
    nextExampleId: Math.max(p.nextExampleId ?? 1, maxId(p.examples) + 1),
  }));

export type Profile = z.infer<typeof ProfileSchema>;
export type TrackedGroup = Profile['trackedGroups'][number];

export class TrackLimitError extends Error {
  constructor() {
    super(`Cannot track more than ${MAX_TRACKED_GROUPS} groups`);
    this.name = 'TrackLimitError';
  }
}

export function loadProfile(path: string): Profile {
  if (!existsSync(path)) {
    const p = ProfileSchema.parse({});
    saveProfile(path, p);
    return p;
  }
  return ProfileSchema.parse(parse(readFileSync(path, 'utf8')) ?? {});
}

export function saveProfile(path: string, p: Profile): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, stringify(ProfileSchema.parse(p)));
  renameSync(tmp, path);
}

export function addRule(p: Profile, text: string): Profile {
  const id = p.nextRuleId;
  return { ...p, nextRuleId: id + 1, rules: [...p.rules, { id, text, createdAt: new Date().toISOString() }] };
}

export function removeRule(p: Profile, id: number): { profile: Profile; removed: boolean } {
  const rules = p.rules.filter((r) => r.id !== id);
  return { profile: { ...p, rules }, removed: rules.length !== p.rules.length };
}

export function addExample(p: Profile, excerpt: string, label: string): Profile {
  const id = p.nextExampleId;
  return {
    ...p,
    nextExampleId: id + 1,
    examples: [...p.examples, { id, excerpt, label, createdAt: new Date().toISOString() }],
  };
}

export function removeExample(p: Profile, id: number): { profile: Profile; removed: boolean } {
  const examples = p.examples.filter((e) => e.id !== id);
  return { profile: { ...p, examples }, removed: examples.length !== p.examples.length };
}

/** Adds the group, or replaces the entry with the same JID. */
export function trackGroup(p: Profile, g: TrackedGroup): Profile {
  const others = p.trackedGroups.filter((x) => x.jid !== g.jid);
  if (others.length >= MAX_TRACKED_GROUPS) throw new TrackLimitError();
  return { ...p, trackedGroups: [...others, g] };
}

export function untrackGroup(p: Profile, jid: string): Profile {
  return { ...p, trackedGroups: p.trackedGroups.filter((g) => g.jid !== jid) };
}

const digits = (s: string): string => s.replace(/\D/g, '');

/** "Ravi (designer)", or just "Ravi" when no role is known. */
export function displayName(l: { name: string; role?: string }): string {
  return l.role ? `${l.name} (${l.role})` : l.name;
}

export function labelFor(p: Profile, jidOrPhone: string): { name: string; label: string; role?: string } | null {
  if (jidOrPhone.endsWith('@g.us')) {
    const g = p.trackedGroups.find((x) => x.jid === jidOrPhone);
    return g ? { name: g.name, label: 'client' } : null;
  }
  const asPerson = (x: Profile['people'][number]) => ({ name: x.name, label: x.label, ...(x.role ? { role: x.role } : {}) });
  const byLid = p.people.find((x) => x.lid !== undefined && x.lid !== '' && x.lid === bareJid(jidOrPhone));
  if (byLid) return asPerson(byLid);
  if (jidOrPhone.endsWith('@lid')) return null; // a LID is not a phone number
  const d = digits(jidOrPhone.split('@')[0]!.replace(/:\d+$/, ''));
  if (!d) return null;
  // Owners often save numbers without the country code: accept a suffix match for >=10 digits.
  const person = p.people.find((x) => {
    const pd = digits(x.phone);
    return pd !== '' && (pd === d || (pd.length >= 10 && d.endsWith(pd)));
  });
  return person ? asPerson(person) : null;
}
