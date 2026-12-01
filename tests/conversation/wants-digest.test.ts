import { describe, it, expect } from 'vitest';
import { wantsDigest } from '../../src/conversation/handle.js';

describe('wantsDigest: a digest runs only when the message asks for one', () => {
  it.each([
    'digest', 'send me the digest for today', 'what did I miss', 'what did I miss today?', 'did I miss anything',
    "what's new", 'anything new?', 'any updates?', 'what happened today?', 'what happened in the last 2 days',
    'catch me up', 'catch me up on the last 2 days', 'summary', 'quick summary of today', 'recap', 'send me last 2 days',
    'send me last 2 days?', 'last 2 days', "today's messages", 'give me this week', 'can you send me what happened in the last 2 days?',
    'morning briefing',
  ])('yes: %s', (t) => { expect(wantsDigest(t)).toBe(true); });

  it.each([
    'did anyone ask for an appointment in the last 2 days?', 'tell me about Sharma\'s messages', "what's new with Priya?",
    'anything new from Gupta?', 'any update on the Gupta invoice in the last 2 days?', 'what happened with the website?',
    'summary of what Sharma said about the invoice', 'what did I miss from Sharma?', 'who asked about pricing this week',
    'is anyone asking for a time or an appointment?', 'pricing enquiries this week', 'show me messages about the invoice',
    'has Priya replied?', 'what did Sharma say today?',
  ])('no: %s', (t) => { expect(wantsDigest(t)).toBe(false); });
});
