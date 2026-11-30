import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parse, stringify } from 'yaml';
import { z } from 'zod';

export const MAX_TRACKED_GROUPS = 15;

export const ContactLabel = z.enum(['client', 'lead', 'vip', 'team', 'family', 'muted', 'other']);

export const ProfileSchema = z.object({
  onboarding: z.enum(['pending', 'done']).default('pending'),
  onboardingStep: z.number().int().nonnegative().default(0),
  trial: z.boolean().default(true),
  paused: z.boolean().default(false),
  timezone: z.string().default('Asia/Kolkata'),
  about: z.string().default(''),
  people: z.array(z.object({
    name: z.string(), phone: z.string(), label: ContactLabel, notes: z.string().optional(),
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
  rules: z.array(z.object({ id: z.number().int(), text: z.string(), createdAt: z.string() })).default([]),
  examples: z.array(z.object({
    id: z.number().int(), excerpt: z.string(), label: z.string(), createdAt: z.string(),
  })).default([]),
});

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

const nextId = (xs: { id: number }[]): number => xs.reduce((m, x) => Math.max(m, x.id), 0) + 1;

export function addRule(p: Profile, text: string): Profile {
  return { ...p, rules: [...p.rules, { id: nextId(p.rules), text, createdAt: new Date().toISOString() }] };
}

export function removeRule(p: Profile, id: number): Profile {
  return { ...p, rules: p.rules.filter((r) => r.id !== id) };
}

export function addExample(p: Profile, excerpt: string, label: string): Profile {
  return {
    ...p,
    examples: [...p.examples, { id: nextId(p.examples), excerpt, label, createdAt: new Date().toISOString() }],
  };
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

export function labelFor(p: Profile, jidOrPhone: string): { name: string; label: string } | null {
  if (jidOrPhone.endsWith('@g.us')) {
    const g = p.trackedGroups.find((x) => x.jid === jidOrPhone);
    return g ? { name: g.name, label: 'client' } : null;
  }
  const d = digits(jidOrPhone.split('@')[0]!);
  if (!d) return null;
  const person = p.people.find((x) => digits(x.phone) === d);
  return person ? { name: person.name, label: person.label } : null;
}
