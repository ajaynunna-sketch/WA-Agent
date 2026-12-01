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
  [['what have you learned', "show what you've learned"], { t: 'show_learned' }],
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
});
