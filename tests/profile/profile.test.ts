import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProfile, saveProfile, addRule, addExample, removeRule, trackGroup, untrackGroup, labelFor, TrackLimitError } from '../../src/profile/profile.js';
import { renderProfileContext } from '../../src/profile/context.js';

const tmp = () => join(mkdtempSync(join(tmpdir(), 'prof-')), 'profile.yaml');
const grp = (i: number) => ({ jid: `120${i}@g.us`, name: `G${i}`, client: `C${i}`, purpose: 'p' });

describe('profile', () => {
  it('template profile validates', () => {
    const p = loadProfile('deployments/_template/profile.yaml');
    expect(p.trial).toBe(true);
    expect(p.digest.times).toEqual(['08:30', '20:30']);
  });
  it('creates default when missing', () => {
    const path = tmp();
    const p = loadProfile(path);
    expect(p.onboarding).toBe('pending');
    expect(p.trial).toBe(true);
    expect(p.onboardingStep).toBe(0);
    expect(p.staleAfterDays).toBe(7);
  });
  it('rejects 16th tracked group', () => {
    let p = loadProfile(tmp());
    for (let i = 1; i <= 15; i++) p = trackGroup(p, grp(i));
    expect(() => trackGroup(p, grp(16))).toThrow(TrackLimitError);
  });
  it('trackGroup replaces same jid, untrackGroup removes', () => {
    let p = loadProfile(tmp());
    p = trackGroup(p, grp(1));
    p = trackGroup(p, { ...grp(1), name: 'New' });
    expect(p.trackedGroups).toHaveLength(1);
    expect(p.trackedGroups[0]!.name).toBe('New');
    expect(untrackGroup(p, grp(1).jid).trackedGroups).toHaveLength(0);
  });
  it('labelFor matches phone by digits and groups by jid', () => {
    let p = loadProfile(tmp());
    p = { ...p, people: [{ name: 'Asha', phone: '+91 98765-43210', label: 'client' }] };
    p = trackGroup(p, grp(1));
    expect(labelFor(p, '919876543210@s.whatsapp.net')).toEqual({ name: 'Asha', label: 'client' });
    expect(labelFor(p, '+91 98765 43210')?.label).toBe('client');
    expect(labelFor(p, grp(1).jid)).toEqual({ name: 'G1', label: 'client' });
    expect(labelFor(p, '911111111111@s.whatsapp.net')).toBeNull();
  });
  it('rule/example ids increment and removeRule works', () => {
    let p = loadProfile(tmp());
    p = addRule(p, 'a'); p = addRule(p, 'b');
    expect(p.rules.map((r) => r.id)).toEqual([1, 2]);
    p = removeRule(p, 1);
    p = addRule(p, 'c');
    expect(p.rules.map((r) => r.id)).toEqual([2, 3]);
    p = addExample(p, 'x', 'lead');
    expect(p.examples[0]!.id).toBe(1);
  });
  it('save then load round-trips', () => {
    const path = tmp();
    let p = loadProfile(path);
    p = addRule(p, 'ignore promos');
    p = trackGroup(p, grp(1));
    saveProfile(path, p);
    expect(loadProfile(path)).toEqual(p);
  });
});

describe('renderProfileContext', () => {
  it('includes all rules and caps examples', () => {
    let p = loadProfile(tmp());
    p = { ...p, about: 'I run a bakery' };
    for (let i = 0; i < 3; i++) p = addRule(p, `RULE_${i}_text`);
    for (let i = 0; i < 20; i++) p = addExample(p, `EXCERPT_${i}_end`, 'lead');
    const out = renderProfileContext(p, {});
    for (let i = 0; i < 3; i++) expect(out).toContain(`RULE_${i}_text`);
    expect(out.match(/EXCERPT_\d+_end/g)).toHaveLength(8);
    expect(out).toContain('I run a bakery');
  });
  it('prefers examples sharing words with forText, then newest', () => {
    let p = loadProfile(tmp());
    p = addExample(p, 'invoice overdue payment', 'urgent');
    for (let i = 0; i < 5; i++) p = addExample(p, `filler${i}`, 'x');
    const out = renderProfileContext(p, { forText: 'Payment reminder', maxExamples: 2 });
    expect(out).toContain('invoice overdue payment');
    expect(out).toContain('filler4');
    expect(out).not.toContain('filler3');
  });
});
