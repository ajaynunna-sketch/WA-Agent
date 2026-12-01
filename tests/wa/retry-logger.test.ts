import { describe, it, expect, vi } from 'vitest';
import { retryAwareLogger } from '../../src/wa/retry-logger.js';

function fakeBase() {
  const calls: { level: string; obj: unknown; msg?: string }[] = [];
  const mk = (level: string) => (obj: unknown, msg?: string) => { calls.push({ level, obj, msg }); };
  return { calls, base: { info: mk('info'), warn: mk('warn'), error: mk('error') } };
}

describe('retryAwareLogger', () => {
  it('surfaces message-retry events at info with only ids, and drops other debug/info noise', () => {
    const { calls, base } = fakeBase();
    const l = retryAwareLogger(base);
    l.debug({ attrs: { id: 'M1', from: '91x@s.whatsapp.net', secret: 'k' }, key: { id: 'M1', participant: '91x:2@s.whatsapp.net' } }, 'recv retry request');
    l.info({ attrs: { id: 'M2' }, key: { participant: 'p' } }, 'will not send message again, as sent too many times');
    l.debug({ jid: 'j', id: 'M3' }, 'recv retry request, but message not available');
    l.debug({ anything: 1 }, 'some other debug line');
    l.info({ anything: 1 }, 'connected to WA');
    l.trace({}, 'trace');
    expect(calls.map((c) => c.msg)).toEqual([
      'recv retry request', 'will not send message again, as sent too many times', 'recv retry request, but message not available',
    ]);
    expect(calls[0]).toEqual({ level: 'info', obj: { ids: ['M1'], participant: '91x:2@s.whatsapp.net' }, msg: 'recv retry request' });
    expect(JSON.stringify(calls)).not.toContain('secret');
  });

  it('keeps the Baileys 7 outgoing-retry session lines with the participant only', () => {
    const { calls, base } = fakeBase();
    const l = retryAwareLogger(base);
    l.debug({ participant: '123:2@lid', retryCount: 1, reason: 'x' }, 'recreating session for outgoing retry');
    l.debug({ participant: '123:2@lid', sendToAll: false }, 'prepared session for retry resend');
    expect(calls).toEqual([
      { level: 'info', obj: { ids: [], participant: '123:2@lid' }, msg: 'recreating session for outgoing retry' },
      { level: 'info', obj: { ids: [], participant: '123:2@lid' }, msg: 'prepared session for retry resend' },
    ]);
  });

  it('passes warn and error through, and child() keeps the filtering', () => {
    const { calls, base } = fakeBase();
    const c = retryAwareLogger(base).child({ class: 'x' });
    c.warn({ a: 1 }, 'w');
    c.error({ b: 2 }, 'e');
    c.debug({}, 'noise');
    expect(calls.map((x) => x.level)).toEqual(['warn', 'error']);
  });
});
