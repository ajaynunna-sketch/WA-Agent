import { describe, it, expect } from 'vitest';
import { LlmFormatError } from '../../src/llm/client.js';
import { ONE_AT_A_TIME, paramSummary, parseDigestTimes, toAction, type ParamCtx } from '../../src/conversation/intent-params.js';
import { FakeLlm } from '../fakes.js';

const NOW = 1_800_000_000_000;

function ctx(): ParamCtx & { llm: FakeLlm } {
  return { llm: new FakeLlm(), now: NOW, timezone: 'Asia/Kolkata' };
}

describe('toAction: deterministic parameters', () => {
  it('reads digest times, guessing am/pm for bare hours', async () => {
    const c = ctx();
    expect(await toAction('digest_times', 'send digest at 9 and 7', c))
      .toEqual({ t: 'command', cmd: { type: 'set_digest', times: ['09:00', '19:00'] } });
    expect(await toAction('digest_times', 'digests at 9:30am, 1 pm and 20:15 pls', c))
      .toEqual({ t: 'command', cmd: { type: 'set_digest', times: ['09:30', '13:00', '20:15'] } });
    expect(c.llm.calls).toHaveLength(0);
  });

  it('asks for digest times when none are given', async () => {
    expect(await toAction('digest_times', 'change the digest timing', ctx())).toEqual({ needs: expect.stringContaining('What times') });
  });

  it('reads digest length words', async () => {
    expect(await toAction('digest_length', 'digest chhota karo', ctx())).toEqual({ t: 'command', cmd: { type: 'set_digest', maxLength: 'short' } });
    expect(await toAction('digest_length', 'put more detail in the digest', ctx())).toEqual({ t: 'command', cmd: { type: 'set_digest', maxLength: 'long' } });
    expect(await toAction('digest_length', 'set digest length to medium', ctx())).toEqual({ t: 'command', cmd: { type: 'set_digest', maxLength: 'medium' } });
    expect(await toAction('digest_length', 'change how the digest looks', ctx())).toEqual({ needs: expect.stringContaining('short, medium or long') });
  });

  it('reads rule and example numbers, or asks', async () => {
    expect(await toAction('forget_rule', 'pls remove rule no 2', ctx())).toEqual({ t: 'command', cmd: { type: 'forget_rule', id: 2 } });
    expect(await toAction('forget_rule', 'delete #3 rule yaar', ctx())).toEqual({ t: 'command', cmd: { type: 'forget_rule', id: 3 } });
    expect(await toAction('forget_rule', 'forget that rule', ctx())).toEqual({ needs: expect.stringContaining('Which rule number?') });
    expect(await toAction('forget_example', 'remove example E4', ctx())).toEqual({ t: 'command', cmd: { type: 'forget_example', id: 4 } });
    expect(await toAction('forget_example', 'delete the example', ctx())).toEqual({ needs: expect.stringContaining('Which example number?') });
  });

  it('reads group numbers for untrack, or asks the plain question', async () => {
    expect(await toAction('untrack_group', 'stop following grp 3', ctx())).toEqual({ t: 'command', cmd: { type: 'untrack_group', index: 3 } });
    expect(await toAction('untrack_group', 'stop tracking that group', ctx()))
      .toEqual({ needs: 'Which group number? Send "list my groups" to see them.' });
  });

  it('track_group: number, client and purpose without the LLM when they are written plainly', async () => {
    const c = ctx();
    expect(await toAction('track_group', 'start tracking group 4 for Sharma, website', c))
      .toEqual({ t: 'command', cmd: { type: 'track_group', index: 4, client: 'Sharma', purpose: 'website' } });
    expect(c.llm.calls).toHaveLength(0);
  });

  it('mute / unmute: a group number or phone number needs no LLM', async () => {
    const c = ctx();
    expect(await toAction('mute', 'silence grp 4', c)).toEqual({ t: 'command', cmd: { type: 'mute', target: '4' } });
    expect(await toAction('unmute', 'bring back +91 98765 43210 pls', c)).toEqual({ t: 'command', cmd: { type: 'unmute', target: '+91 98765 43210' } });
    expect(c.llm.calls).toHaveLength(0);
  });

  it('tag: name, phone and label written plainly need no LLM', async () => {
    const c = ctx();
    expect(await toAction('tag', 'save Priya 9876543210 as client', c))
      .toEqual({ t: 'command', cmd: { type: 'tag', phone: '9876543210', name: 'Priya', label: 'client' } });
    expect(c.llm.calls).toHaveLength(0);
  });

  it('digest_now reads a time window, including Telugu/Hindi today/yesterday words', async () => {
    expect(await toAction('digest_now', 'digest bhejo', ctx())).toEqual({ t: 'digest' });
    expect(await toAction('digest_now', 'what did i miss in the last 2 days', ctx())).toEqual({ t: 'digest', sinceHours: 48 });
    const today = await toAction('digest_now', 'ivvala digest pampu', ctx());
    expect(today).toMatchObject({ t: 'digest' });
    expect((today as { sinceHours: number }).sinceHours).toBeGreaterThanOrEqual(1);
    const y = await toAction('digest_now', 'kal ka digest', ctx());
    expect((y as { sinceHours: number }).sinceHours).toBeGreaterThan(24);
  });

  it('items: numbers from the text; several "done" numbers need a confirmation; none falls through', async () => {
    expect(await toAction('items_done', '1 and 3 aipoyayi', ctx())).toEqual({ t: 'items', numbers: [1, 3], verb: { kind: 'done' }, confirm: true });
    expect(await toAction('items_done', 'i replied to 3', ctx())).toEqual({ t: 'items', numbers: [3], verb: { kind: 'done' } });
    expect(await toAction('items_show', '2 chupinchu', ctx())).toEqual({ t: 'items', numbers: [2], verb: { kind: 'show' } });
    expect(await toAction('items_label', 'number 2 is not a lead', ctx())).toEqual({ t: 'items', numbers: [2], verb: { kind: 'label', label: 'not a lead' } });
    expect(await toAction('items_label', '3 looks urgent', ctx())).toEqual({ t: 'items', numbers: [3], verb: { kind: 'label', label: 'urgent' } });
    expect(await toAction('items_done', 'the Priya one is sorted', ctx())).toBeNull();
    expect(await toAction('items_label', '2 hmm', ctx())).toBeNull();
  });

  it('missed calls default to the last 7 days, or read the window', async () => {
    expect(await toAction('missed_calls', 'evaru call chesaru', ctx())).toEqual({ t: 'calls', sinceHours: 168, label: 'in the last 7 days' });
    expect(await toAction('missed_calls', 'koi missed call in the last 2 days', ctx())).toEqual({ t: 'calls', sinceHours: 48, label: 'in the last 2 days' });
  });

  it('maps the simple intents', async () => {
    const c = ctx();
    expect(await toAction('show_learned', 'x', c)).toEqual({ t: 'show_learned' });
    expect(await toAction('list_groups', 'x', c)).toEqual({ t: 'list_groups' });
    expect(await toAction('pause', 'x', c)).toEqual({ t: 'command', cmd: { type: 'pause' } });
    expect(await toAction('resume', 'x', c)).toEqual({ t: 'command', cmd: { type: 'resume' } });
    expect(await toAction('end_trial', 'x', c)).toEqual({ t: 'command', cmd: { type: 'end_trial' } });
    expect(await toAction('help', 'x', c)).toEqual({ t: 'help' });
    expect(await toAction('undo', 'x', c)).toEqual({ t: 'undo' });
    expect(await toAction('confirm', 'x', c)).toEqual({ t: 'confirm' });
    expect(await toAction('cancel', 'x', c)).toEqual({ t: 'cancel' });
    expect(await toAction('teach_rule', 'gupta payments are urgent', c)).toEqual({ t: 'feedback', text: 'gupta payments are urgent' });
    expect(await toAction('about_me', 'i run a bakery', c)).toEqual({ t: 'persona', text: 'i run a bakery' });
    expect(await toAction('question', 'did sharma reply', c)).toEqual({ t: 'question', text: 'did sharma reply' });
    expect(c.llm.calls).toHaveLength(0);
  });
});

describe('toAction: small LLM extraction', () => {
  it('track_group asks the LLM for the client when it is not written plainly', async () => {
    const c = ctx();
    c.llm.queueJson({ index: 4, client: 'Gupta', purpose: 'orders' });
    expect(await toAction('track_group', 'grp 4 is gupta ji ka orders wala, track it', c))
      .toEqual({ t: 'command', cmd: { type: 'track_group', index: 4, client: 'Gupta', purpose: 'orders' } });
    expect(c.llm.calls).toHaveLength(1);
    const call = c.llm.calls[0]!;
    expect(call.priority).toBe('ask');
    expect(call.user).toContain(JSON.stringify('grp 4 is gupta ji ka orders wala, track it'));
  });

  it('track_group without a number asks for it; without a client asks for that', async () => {
    const c = ctx();
    c.llm.queueJson({ index: null, client: 'Gupta', purpose: '' });
    expect(await toAction('track_group', 'track gupta ji ka group', c)).toEqual({ needs: 'Which group number? Send "list my groups" to see them.' });
    c.llm.queueJson({ index: 4, client: '', purpose: '' });
    expect(await toAction('track_group', 'pls watch grp 4', c)).toEqual({ needs: expect.stringContaining('Which client') });
  });

  it('mute by name uses the LLM target', async () => {
    const c = ctx();
    c.llm.queueJson({ target: 'Cricket group' });
    expect(await toAction('mute', 'stop showing me the cricket group stuff', c)).toEqual({ t: 'command', cmd: { type: 'mute', target: 'Cricket group' } });
    c.llm.queueJson({ target: '' });
    expect(await toAction('unmute', 'unmute that one', c)).toEqual({ needs: expect.stringContaining('Which chat should I unmute?') });
  });

  it('tag fills the name and label from the LLM; keeps the phone read from the text', async () => {
    const c = ctx();
    c.llm.queueJson({ phone: '000', name: 'Ravi', label: 'team' });
    expect(await toAction('tag', "Ravi's number +91 98765 43210, he works with me", c))
      .toEqual({ t: 'command', cmd: { type: 'tag', phone: '+91 98765 43210', name: 'Ravi', label: 'team' } });
  });

  it('tag with no phone reads names and roles and returns an assign action, without the LLM', async () => {
    const c = ctx();
    expect(await toAction('tag', 'ravi is on my team', c)).toEqual({ t: 'assign', people: [{ name: 'ravi' }], label: 'team' });
    expect(await toAction('tag', 'Ravi and Suresh are my team', c))
      .toEqual({ t: 'assign', people: [{ name: 'Ravi' }, { name: 'Suresh' }], label: 'team' });
    expect(await toAction('tag', 'Ravi is my designer and Suresh does SEO', c))
      .toEqual({ t: 'assign', people: [{ name: 'Ravi', role: 'designer' }, { name: 'Suresh', role: 'SEO' }], label: 'team' });
    expect(c.llm.calls).toHaveLength(0);
  });

  it('tag with no phone falls back to the LLM for names, and asks for a name when there is none', async () => {
    const c = ctx();
    c.llm.queueJson({ people: [{ name: 'Suresh', role: 'designer' }], label: null });
    expect(await toAction('tag', 'note down suresh for design work', c)).toEqual({ t: 'assign', people: [{ name: 'Suresh', role: 'designer' }], label: null });
    expect(c.llm.calls[0]!.system).toContain('people');
    c.llm.queueJson({ people: [], label: 'client' });
    expect(await toAction('tag', 'save this contact as client', c)).toEqual({ needs: expect.stringContaining("What's their name?") });
  });

  it('tag with a phone keeps the phone path and adds the role', async () => {
    expect(await toAction('tag', 'Priya 9876543210 is my designer', ctx()))
      .toEqual({ t: 'command', cmd: { type: 'tag', phone: '9876543210', name: 'Priya', label: 'team', role: 'designer' } });
  });

  it('unusable model output becomes the plain question; a transport error propagates', async () => {
    const c = ctx();
    c.llm.failNext(new LlmFormatError('bad'));
    expect(await toAction('mute', 'stop showing me the cricket group stuff', c)).toEqual({ needs: expect.stringContaining('Which chat should I mute?') });
    c.llm.failNext(new Error('connect ECONNREFUSED'));
    await expect(toAction('mute', 'stop showing me the cricket group stuff', c)).rejects.toThrow('ECONNREFUSED');
  });
});

describe('review fixes', () => {
  it('items: an incidental number in a description is not an item number', async () => {
    expect(await toAction('items_done', 'sharma sent the 2 invoices, mark done', ctx())).toBeNull();
    expect(await toAction('items_done', 'done, paid 500', ctx())).toBeNull();
    expect(await toAction('items_done', 'priya order of 50 kg is done', ctx())).toBeNull();
    expect(await toAction('items_done', '2 invoices pending done', ctx())).toBeNull();
  });

  it('items: item-reference forms still work', async () => {
    const done = (numbers: number[]) => ({ t: 'items', numbers, verb: { kind: 'done' }, ...(numbers.length > 1 ? { confirm: true } : {}) });
    expect(await toAction('items_done', 'done 2', ctx())).toEqual(done([2]));
    expect(await toAction('items_done', '#2 is done', ctx())).toEqual(done([2]));
    expect(await toAction('items_done', 'item 3 complete', ctx())).toEqual(done([3]));
    expect(await toAction('items_done', 'no. 4 handled', ctx())).toEqual(done([4]));
    expect(await toAction('items_done', 'the 2nd one is sorted', ctx())).toEqual(done([2]));
    expect(await toAction('items_done', 'the second one is done', ctx())).toEqual(done([2]));
    expect(await toAction('items_done', '1, 2 and 4 done', ctx())).toEqual(done([1, 2, 4]));
    expect(await toAction('items_done', '1 um 3 um mudinjiduchu', ctx())).toEqual(done([1, 3]));
    expect(await toAction('items_done', 'mark 2 as done pls', ctx())).toEqual(done([2]));
  });

  it('digest times read morning/evening words next to each number', () => {
    expect(parseDigestTimes('digest at 7 in the morning')).toEqual({ times: ['07:00'], guessed: false });
    expect(parseDigestTimes('morning digest at 7')).toEqual({ times: ['07:00'], guessed: false });
    expect(parseDigestTimes('subah 7 baje digest')).toEqual({ times: ['07:00'], guessed: false });
    expect(parseDigestTimes('send digest at 6 morning and 9 night')).toEqual({ times: ['06:00', '21:00'], guessed: false });
    expect(parseDigestTimes('digest at 12 noon')).toEqual({ times: ['12:00'], guessed: false });
    expect(parseDigestTimes('shaam 6 baje')).toEqual({ times: ['18:00'], guessed: false });
    expect(parseDigestTimes('send digest at 9 and 7')).toEqual({ times: ['09:00', '19:00'], guessed: true });
    expect(parseDigestTimes('digest at 9am and 7pm')).toEqual({ times: ['09:00', '19:00'], guessed: false });
    expect(parseDigestTimes('digest at 20:15')).toEqual({ times: ['20:15'], guessed: false });
  });

  it('a qualifier word before a number belongs to that number, never across "and"/"aur"', () => {
    expect(parseDigestTimes('shaam 6 baje aur subah 8 baje')).toEqual({ times: ['08:00', '18:00'], guessed: false });
    expect(parseDigestTimes('evening 6 and morning 8')).toEqual({ times: ['08:00', '18:00'], guessed: false });
    expect(parseDigestTimes('subah 7 aur shaam 7')).toEqual({ times: ['07:00', '19:00'], guessed: false });
    expect(parseDigestTimes('poddhuna 8 mariyu sayantram 6')).toEqual({ times: ['08:00', '18:00'], guessed: false });
    // Words on both sides that disagree: read the nearer one, but show it before acting.
    expect(parseDigestTimes('subah 7 shaam')).toMatchObject({ guessed: true });
  });

  it('a message naming one half of the day replaces only that time', async () => {
    const c = { ...ctx(), digestTimes: ['09:00', '19:00'] };
    expect(await toAction('digest_times', 'move the evening digest to 8pm', c))
      .toEqual({ t: 'command', cmd: { type: 'set_digest', times: ['09:00', '20:00'] } });
    expect(await toAction('digest_times', 'subah 7 baje digest', c))
      .toEqual({ t: 'command', cmd: { type: 'set_digest', times: ['07:00', '19:00'] } });
    expect(await toAction('digest_times', 'change the digest to 8am', c))
      .toEqual({ t: 'command', cmd: { type: 'set_digest', times: ['08:00', '19:00'] } });
    // No half-of-day word and no "move … to": the times given are the new schedule.
    expect(await toAction('digest_times', 'send digest only at 8pm', c))
      .toEqual({ t: 'command', cmd: { type: 'set_digest', times: ['20:00'] } });
    expect(await toAction('digest_times', 'digest at 6 morning and 9 night', c))
      .toEqual({ t: 'command', cmd: { type: 'set_digest', times: ['06:00', '21:00'] } });
  });

  it('more than one number for a single-target intent asks for one at a time', async () => {
    expect(ONE_AT_A_TIME).toBe('One at a time please — which one?');
    expect(await toAction('forget_rule', 'forget rule 2 and 3', ctx())).toEqual({ needs: ONE_AT_A_TIME });
    expect(await toAction('forget_example', 'remove examples 2 and 5', ctx())).toEqual({ needs: ONE_AT_A_TIME });
    expect(await toAction('mute', 'mute groups 2 and 4', ctx())).toEqual({ needs: ONE_AT_A_TIME });
    expect(await toAction('untrack_group', 'stop tracking 3 and 5', ctx())).toEqual({ needs: ONE_AT_A_TIME });
  });

  it('summarises the parameters of an action for a check question', () => {
    expect(paramSummary({ t: 'command', cmd: { type: 'set_digest', times: ['09:00', '19:00'] } })).toBe('09:00 and 19:00');
    expect(paramSummary({ t: 'command', cmd: { type: 'set_digest', maxLength: 'short' } })).toBe('short');
    expect(paramSummary({ t: 'command', cmd: { type: 'track_group', index: 3, client: 'Sharma', purpose: 'SEO' } })).toBe('group 3 for Sharma, SEO');
    expect(paramSummary({ t: 'command', cmd: { type: 'unmute', target: 'Cricket' } })).toBe('Cricket');
    expect(paramSummary({ t: 'command', cmd: { type: 'tag', phone: '+91 98765 43210', name: 'Ravi', label: 'team' } })).toBe('Ravi, +91 98765 43210, team');
    expect(paramSummary({ t: 'assign', people: [{ name: 'Ravi', role: 'designer' }, { name: 'Suresh' }], label: 'team' })).toBe('Ravi (designer) and Suresh, team');
    expect(paramSummary({ t: 'digest', sinceHours: 48 })).toBe('last 48 hours');
    expect(paramSummary({ t: 'items', numbers: [2], verb: { kind: 'show' } })).toBe('item 2');
    expect(paramSummary({ t: 'items', numbers: [1, 3], verb: { kind: 'label', label: 'lead' } })).toBe('items 1 and 3: lead');
    expect(paramSummary({ t: 'calls', sinceHours: 48, label: 'in the last 2 days' })).toBe('in the last 2 days');
    expect(paramSummary({ t: 'command', cmd: { type: 'pause' } })).toBeNull();
    expect(paramSummary({ t: 'command', cmd: { type: 'forget_rule', id: 2 } })).toBeNull();
    expect(paramSummary({ t: 'show_learned' })).toBeNull();
  });
});
