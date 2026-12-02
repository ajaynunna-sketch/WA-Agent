import { describe, it, expect } from 'vitest';
import { matchShortcut } from '../../src/conversation/shortcuts.js';

const now = Date.UTC(2026, 11, 3, 10, 0);
const ctx = { now, timezone: 'Asia/Kolkata', clarificationPending: false };
const pend = { ...ctx, clarificationPending: true };
const done = (numbers: number[]) => ({ t: 'items', numbers, verb: { kind: 'done' } });
const show = (n: number) => ({ t: 'items', numbers: [n], verb: { kind: 'show' } });
const label = (n: number, l: string) => ({ t: 'items', numbers: [n], verb: { kind: 'label', label: l } });

const table: Array<[string[], unknown]> = [
  [['yes', 'Yes please', 'ok do it', 'confirm'], { t: 'confirm' }],
  [['no', 'cancel', "don't"], { t: 'cancel' }],
  [['undo', 'undo that'], { t: 'undo' }],
  [['help', 'what can you do?'], { t: 'help' }],
  [['digest', 'digest now', 'send digest'], { t: 'digest' }],
  [['digest for last 2 days', 'Digest for the last 2 days.', 'summary of last 2 days'], { t: 'digest', sinceHours: 48 }],
  [['digest last 6 hours', 'last 6 hrs digest'], { t: 'digest', sinceHours: 6 }],
  [['digest for today'], { t: 'digest', sinceHours: 16 }],
  [['digest for yesterday'], { t: 'digest', sinceHours: 40 }],
  [['digest this week', 'weekly digest'], { t: 'digest', sinceHours: 168 }],
  [['digest for last 90 days'], { t: 'digest', sinceHours: 720 }],
  [['list my groups', 'show groups'], { t: 'list_groups' }],
  [['what have you learned', "show what you've learned", 'what have learned', 'what you learned', 'what did you learn?', 'show learned',
    'learned?', 'my rules', 'show rules', 'what rules do you have', 'what have I taught you', 'what all have you learnt so far'], { t: 'show_learned' }],
  [['2 done', 'done 2', '#2 is done', '2 handled', 'replied to 2'], done([2])],
  [['1 and 3 are done', '1,3 done'], done([1, 3])],
  [['show 2', 'show me 2', 'open 2', 'details 2', "what's 2"], show(2)],
  [['2 is not a lead', "2 isn't a lead"], label(2, 'not a lead')],
  [['2 is a lead'], label(2, 'lead')],
  [['3 is urgent'], label(3, 'urgent')],
  [['3 not urgent'], label(3, 'not urgent')],
  [['2'], show(2)],
  [['what did 2 ask about the invoice?', 'has Sharma replied?', 'Gupta is always urgent', 'digest at 9am', 'hello there', ''], null],
];

describe('matchShortcut', () => {
  for (const [inputs, out] of table)
    for (const i of inputs) it(`${JSON.stringify(i)}`, () => expect(matchShortcut(i, ctx)).toEqual(out));

  it('2 while clarification pending -> choose', () => {
    expect(matchShortcut('2', pend)).toEqual({ t: 'choose', option: 2 });
    expect(matchShortcut('#2', pend)).toEqual({ t: 'choose', option: 2 });
  });
  it('ordinals when clarification pending', () => {
    expect(matchShortcut('first', pend)).toEqual({ t: 'choose', option: 1 });
    expect(matchShortcut('Second one', pend)).toEqual({ t: 'choose', option: 2 });
    expect(matchShortcut('third', pend)).toEqual({ t: 'choose', option: 3 });
    expect(matchShortcut('first', ctx)).toBeNull();
  });
  it('handles emoji and fillers', () => {
    expect(matchShortcut('Please undo 👍', ctx)).toEqual({ t: 'undo' });
    expect(matchShortcut('can you send me the digest?', ctx)).toEqual({ t: 'digest' });
  });
  it('digest for today near midnight is at least 1 hour', () => {
    const n = Date.UTC(2026, 11, 3, 18, 31); // 00:01 IST
    expect(matchShortcut('digest for today', { ...ctx, now: n })).toEqual({ t: 'digest', sinceHours: 1 });
  });

  it('digest since a weekday or this morning', () => {
    // ctx.now is Thursday 15:30 in Kolkata: today is 16 hours (rounded up) since midnight
    expect(matchShortcut('digest since Monday', ctx)).toEqual({ t: 'digest', sinceHours: 16 + 72 });
    expect(matchShortcut('digest since mon', ctx)).toEqual({ t: 'digest', sinceHours: 16 + 72 });
    expect(matchShortcut('digest since thursday', ctx)).toEqual({ t: 'digest', sinceHours: 16 });
    expect(matchShortcut('digest since friday', ctx)).toEqual({ t: 'digest', sinceHours: 16 + 144 });
    expect(matchShortcut('digest this morning', ctx)).toEqual({ t: 'digest', sinceHours: 16 });
    expect(matchShortcut('digest since this morning', ctx)).toEqual({ t: 'digest', sinceHours: 16 });
    expect(matchShortcut('digest since sunny', ctx)).toBeNull();
  });
  it('only acknowledging emoji are acks; a no-emoji cancels a pending question', () => {
    for (const t of ['👍', '🙏', '👌', '✅', '❤️', '😊', '🙂', '👍🏽', '👍 !']) expect(matchShortcut(t, ctx), t).toEqual({ t: 'ack' });
    for (const t of ['❌', '👎', '🤔', '?', '??', '😡']) expect(matchShortcut(t, ctx), t).toBeNull();
    expect(matchShortcut('❌', { ...ctx, confirmPending: true })).toEqual({ t: 'cancel' });
    expect(matchShortcut('👎', pend)).toEqual({ t: 'cancel' });
    expect(matchShortcut('🤔', { ...ctx, confirmPending: true })).toBeNull();
  });
  it('acknowledgements', () => {
    for (const t of ['thanks', 'Thank you!', 'thx', 'great', 'cool', 'nice', 'noted', 'got it', 'ok thanks', 'great, thanks', '👍', '🙏', 'ok', 'okay']) {
      expect(matchShortcut(t, ctx), t).toEqual({ t: 'ack' });
    }
    expect(matchShortcut('ok', { ...ctx, confirmPending: true })).toEqual({ t: 'confirm' });
    expect(matchShortcut('ok', pend)).toEqual({ t: 'confirm' });
    expect(matchShortcut('thanks, and what did Sharma say?', ctx)).toBeNull();
  });
  it('numbered commands map straight to their Command', () => {
    const c = (cmd: unknown) => ({ t: 'command', cmd });
    expect(matchShortcut('forget rule 2', ctx)).toEqual(c({ type: 'forget_rule', id: 2 }));
    expect(matchShortcut('delete rule #3', ctx)).toEqual(c({ type: 'forget_rule', id: 3 }));
    expect(matchShortcut('remove example E4', ctx)).toEqual(c({ type: 'forget_example', id: 4 }));
    expect(matchShortcut('forget example 5', ctx)).toEqual(c({ type: 'forget_example', id: 5 }));
    expect(matchShortcut('Track group 3 for Sharma Traders, website', ctx))
      .toEqual(c({ type: 'track_group', index: 3, client: 'Sharma Traders', purpose: 'website' }));
    expect(matchShortcut('track 3 as Gupta', ctx)).toEqual(c({ type: 'track_group', index: 3, client: 'Gupta', purpose: '' }));
    expect(matchShortcut('untrack group 3', ctx)).toEqual(c({ type: 'untrack_group', index: 3 }));
    expect(matchShortcut('stop tracking 3', ctx)).toEqual(c({ type: 'untrack_group', index: 3 }));
    expect(matchShortcut('mute group 4', ctx)).toEqual(c({ type: 'mute', target: '4' }));
    expect(matchShortcut('unmute 4', ctx)).toEqual(c({ type: 'unmute', target: '4' }));
    expect(matchShortcut('pause', ctx)).toEqual(c({ type: 'pause' }));
    expect(matchShortcut('pause digests', ctx)).toEqual(c({ type: 'pause' }));
    expect(matchShortcut('resume', ctx)).toEqual(c({ type: 'resume' }));
    expect(matchShortcut('end trial', ctx)).toEqual(c({ type: 'end_trial' }));
    // commands are matched even while a clarification is pending
    expect(matchShortcut('forget rule 2', pend)).toEqual(c({ type: 'forget_rule', id: 2 }));
  });
  it('"here\'s more about me" is a persona message', () => {
    expect(matchShortcut("Here's more about me: I run a bakery", ctx)).toEqual({ t: 'persona', text: "Here's more about me: I run a bakery" });
    expect(matchShortcut('about me: I run a bakery', ctx)).toEqual({ t: 'persona', text: 'about me: I run a bakery' });
    expect(matchShortcut('more about me: weekends are family time', ctx)).toEqual({ t: 'persona', text: 'more about me: weekends are family time' });
    expect(matchShortcut('heres more about me — I also teach on weekends', ctx)).toEqual({ t: 'persona', text: 'heres more about me — I also teach on weekends' });
    expect(matchShortcut('here is more about me I do logo design too', ctx)).toEqual({ t: 'persona', text: 'here is more about me I do logo design too' });
  });
  it('ordinary sentences that mention "about me" are not persona messages', () => {
    for (const t of [
      "About me and Priya's meeting, did she confirm?",
      'about me being late — did Kumar complain?',
      'more about me later',
      "here's more about me",
      'about me: just this', // fewer than 3 words after the colon
      "here's more about me: am I a lead for Kumar?",
    ]) expect(matchShortcut(t, ctx)?.t, t).not.toBe('persona');
    expect(matchShortcut('what do you know about me?', ctx)).toBeNull();
  });
});

describe('show_learned does not swallow other messages', () => {
  const ctx = { now: Date.UTC(2026, 11, 3, 10, 0), timezone: 'Asia/Kolkata', clarificationPending: false };
  it.each(['forget rule 2', 'what did Sharma learn about the invoice', 'add a rule: invoices are urgent', 'I learned that Gupta pays late'])('%s', (t) => {
    expect(matchShortcut(t, ctx)?.t).not.toBe('show_learned');
  });
});
