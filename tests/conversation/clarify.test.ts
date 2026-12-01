import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db/schema.js';
import { ProfileSchema, saveProfile, type Profile } from '../../src/profile/profile.js';
import { latestPendingAction } from '../../src/db/repo.js';
import { askClarification, type ClarifyOption, type Clarification, pendingClarification, resolveChoice } from '../../src/conversation/clarify.js';
import { executeCommand } from '../../src/commands/commands.js';
import { FakeLlm, FakeWa } from '../fakes.js';

const NOW = 1_800_000_000_000;
const opts: ClarifyOption[] = [
  { label: 'Priya — wants the quote', action: { t: 'items', numbers: [1], verb: { kind: 'done' } } },
  { label: 'Sharma Traders — invoice', action: { t: 'items', numbers: [2], verb: { kind: 'done' } } },
];

describe('clarification state', () => {
  it('formats the question and stores it', () => {
    const db = openDb(':memory:');
    const msg = askClarification(db, NOW, 'Did you mean', opts);
    expect(msg).toBe('Did you mean\n1) Priya — wants the quote\n2) Sharma Traders — invoice\nReply with the number.');
    expect(pendingClarification(db, NOW + 1000)?.options).toHaveLength(2);
  });
  it('keeps at most 3 options', () => {
    const db = openDb(':memory:');
    askClarification(db, NOW, 'q', [opts[0]!, opts[1]!, opts[0]!, opts[1]!]);
    expect(pendingClarification(db, NOW)?.options).toHaveLength(3);
  });
  it('clarification expires after 10 minutes', () => {
    const db = openDb(':memory:');
    askClarification(db, NOW, 'q', opts);
    expect(pendingClarification(db, NOW + 9 * 60_000)).not.toBeNull();
    expect(pendingClarification(db, NOW + 10 * 60_000 + 1)).toBeNull();
  });
  it('a new confirmation replaces a pending clarification', async () => {
    const db = openDb(':memory:');
    const profilePath = join(mkdtempSync(join(tmpdir(), 'cl-')), 'p.yaml');
    let profile: Profile = ProfileSchema.parse({ rules: [{ id: 1, text: 'x', createdAt: '2026-01-01' }] });
    saveProfile(profilePath, profile);
    const deps = { db, llm: new FakeLlm(), wa: new FakeWa(), profilePath, getProfile: () => profile,
      setProfile: (p: Profile) => { profile = p; }, runDigestNow: vi.fn(async () => {}), onDigestSettingsChanged: vi.fn() };
    askClarification(db, NOW, 'q', opts);
    expect(await executeCommand(deps, { type: 'confirm' }, NOW + 1)).toBe("There's nothing waiting for a yes right now.");
    await executeCommand(deps, { type: 'forget_rule', id: 1 }, NOW + 2);
    expect(pendingClarification(db, NOW + 3)).toBeNull();
    expect((latestPendingAction<{ kind?: string }>(db))?.payload.kind).toBeUndefined();
  });
});

describe('resolveChoice', () => {
  const pending = { question: 'q', options: opts };
  it('accepts "2", "the second", and option words', () => {
    expect(resolveChoice(pending, '2')).toEqual(opts[1]!.action);
    expect(resolveChoice(pending, ' 1) ')).toEqual(opts[0]!.action);
    expect(resolveChoice(pending, 'the second')).toEqual(opts[1]!.action);
    expect(resolveChoice(pending, 'first one')).toEqual(opts[0]!.action);
    expect(resolveChoice(pending, 'the Priya one')).toEqual(opts[0]!.action);
    expect(resolveChoice(pending, 'Sharma')).toEqual(opts[1]!.action);
  });
  it('resolves only bare option references', () => {
    const pri: Clarification = { question: 'q', options: [
      { label: 'Priya Interiors — quote', action: { t: 'help' } },
      { label: 'Sharma Traders — invoice', action: { t: 'undo' } },
    ] };
    expect(resolveChoice(pri, 'Priya Interiors')).toEqual({ t: 'help' });
    expect(resolveChoice(pri, 'the first one')).toEqual({ t: 'help' });
    expect(resolveChoice(pri, 'option 2')).toEqual({ t: 'undo' });
    expect(resolveChoice(pending, 'Sharma')).toEqual(opts[1]!.action);
    expect(resolveChoice(pending, 'the Priya one')).toEqual(opts[0]!.action);
    for (const q of ['has Sharma replied?', 'what was the first thing Sharma said', 'send the quote to Priya', 'Sharma replied yesterday about the invoice thing'])
      expect(resolveChoice(pending, q)).toBeNull();
  });
  it('returns null when unclear', () => {
    expect(resolveChoice(pending, '5')).toBeNull();
    expect(resolveChoice(pending, 'banana')).toBeNull();
    expect(resolveChoice(pending, 'the one')).toBeNull();
  });
});
