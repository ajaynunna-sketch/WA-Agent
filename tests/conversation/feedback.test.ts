import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db/schema.js';
import { ProfileSchema, saveProfile, type Profile } from '../../src/profile/profile.js';
import { executeCommand } from '../../src/commands/commands.js';
import { learnFeedback } from '../../src/conversation/feedback.js';
import { LlmFormatError } from '../../src/llm/client.js';
import { FakeLlm, FakeWa } from '../fakes.js';

const NOW = 1_800_000_000_000;
function setup() {
  const db = openDb(':memory:');
  const llm = new FakeLlm();
  const profilePath = join(mkdtempSync(join(tmpdir(), 'fb-')), 'profile.yaml');
  let profile: Profile = ProfileSchema.parse({ trackedGroups: [{ jid: '1203@g.us', name: 'Cricket group', client: 'x', purpose: 'y' }] });
  saveProfile(profilePath, profile);
  const deps = {
    db, llm, wa: new FakeWa(), profilePath, now: NOW,
    getProfile: () => profile, setProfile: (p: Profile) => { profile = p; },
    runDigestNow: vi.fn(async () => {}), onDigestSettingsChanged: vi.fn(),
  };
  return { deps, llm, get profile() { return profile; } };
}

describe('learnFeedback', () => {
  it('adds a rule and replies with what changed; undo removes it', async () => {
    const s = setup();
    s.llm.queueJson({ rules: ["Gupta's payment messages are always urgent"], mute: [], digest: {}, examples: [] });
    const r = await learnFeedback(s.deps, "Gupta's payment messages are always urgent");
    expect(r).toMatch(/^Got it — /);
    expect(r).toContain('undo');
    expect(s.llm.calls[0]!.system).toContain('always, never or every');
    expect(s.profile.rules.map((x) => x.text)).toEqual(["Gupta's payment messages are always urgent"]);
    expect(await executeCommand(s.deps, { type: 'undo' }, NOW)).toBe('Undone.');
    expect(s.profile.rules).toHaveLength(0);
  });

  it('"keep it shorter" sets maxLength short', async () => {
    const s = setup();
    s.llm.queueJson({ rules: [], mute: [], digest: { maxLength: 'short' }, examples: [] });
    const r = await learnFeedback(s.deps, 'keep it shorter');
    expect(s.profile.digest.maxLength).toBe('short');
    expect(r).toContain('short');
    expect(s.deps.onDigestSettingsChanged).toHaveBeenCalled();
    await executeCommand(s.deps, { type: 'undo' }, NOW);
    expect(s.profile.digest.maxLength).not.toBe('short');
  });

  it('mutes resolve, unresolved are mentioned, bad times dropped; one undo entry for all', async () => {
    const s = setup();
    s.llm.queueJson({ rules: [], mute: ['+91 98765 43210', 'Nobody'], digest: { times: ['9am', '18:00'] }, examples: [{ excerpt: 'hi there', label: 'spam' }] });
    const r = (await learnFeedback(s.deps, 'x'))!;
    expect(s.profile.muted).toEqual(['919876543210@s.whatsapp.net']);
    expect(r).toContain("I couldn't find a chat called Nobody");
    expect(r).toContain('9am');
    expect(s.profile.digest.times).toEqual(['18:00']);
    expect(s.profile.examples).toHaveLength(1);
    await executeCommand(s.deps, { type: 'undo' }, NOW);
    expect(s.profile.muted).toEqual([]);
    expect(s.profile.examples).toHaveLength(0);
    expect(await executeCommand(s.deps, { type: 'undo' }, NOW)).toBe('Nothing to undo.');
  });

  it('a tracked client group is not muted without a yes', async () => {
    const s = setup();
    s.llm.queueJson({ rules: [], mute: ['Cricket group'], digest: {}, examples: [] });
    const r = (await learnFeedback(s.deps, "I don't care about the Cricket group"))!;
    expect(r).toBe("Mute Cricket group? It's one of your client chats. Reply yes to confirm.");
    expect(s.profile.muted).toEqual([]);
    expect(await executeCommand(s.deps, { type: 'confirm' }, NOW + 1)).toMatch(/^Done: mute Cricket group/);
    expect(s.profile.muted).toEqual(['1203@g.us']);
  });

  it('a chat labelled client or vip is not muted without a yes; other changes still apply', async () => {
    const s = setup();
    s.deps.setProfile({ ...s.profile, people: [{ name: 'Gupta', phone: '+91 98111 22233', label: 'vip' }] });
    s.llm.queueJson({ rules: ['Promotions are never urgent'], mute: ['+91 98111 22233'], digest: {}, examples: [] });
    const r = (await learnFeedback(s.deps, 'stop showing me Gupta, promotions are never urgent'))!;
    expect(r).toContain('noted the rule "Promotions are never urgent"');
    expect(r).toContain("Mute Gupta? It's one of your client chats. Reply yes to confirm.");
    expect(s.profile.muted).toEqual([]);
    expect(s.profile.rules).toHaveLength(1);
    await executeCommand(s.deps, { type: 'confirm' }, NOW + 1);
    expect(s.profile.muted).toEqual(['919811122233@s.whatsapp.net']);
  });

  it('nothing usable returns null', async () => {
    const s = setup();
    s.llm.queueJson({ rules: [], mute: [], digest: {}, examples: [] });
    expect(await learnFeedback(s.deps, 'blah')).toBeNull();
    s.llm.failNext(new LlmFormatError('bad'));
    expect(await learnFeedback(s.deps, 'blah')).toBeNull();
  });
});
