import { describe, it, expect, vi } from 'vitest';
import { DisconnectReason } from '@whiskeysockets/baileys';
import { SentMessageCache, disconnectAction, nextBackoff, resolveWaVersion, selfPort, socketOptions } from '../../src/wa/baileys.js';

function fakeSock(user: { id: string; lid?: string } | undefined = { id: '910000000000:5@s.whatsapp.net', lid: '123456789:5@lid' }) {
  return {
    user,
    sendMessage: vi.fn(async (_jid: string, c: { text: string }, o?: { messageId?: string }) =>
      ({ key: { id: o?.messageId ?? 'SERVER-ID' }, message: { conversation: c.text } })),
    groupFetchAllParticipating: vi.fn(async () => ({
      'g1@g.us': { id: 'g1@g.us', subject: 'Sharma Website' },
      'g2@g.us': { id: 'g2@g.us', subject: '' },
    })),
  };
}

describe('selfPort', () => {
  it('sends only to the phone JID of the logged-in user, with a pre-registered id', async () => {
    const sock = fakeSock();
    const sent = new Set<string>();
    const order: string[] = [];
    const cache = new SentMessageCache();
    const beforeSend = vi.fn((id: string) => { order.push(`pre:${id}`); expect(sent.has(id)).toBe(true); });
    sock.sendMessage.mockImplementationOnce(async (_j, c, o) => {
      order.push(`send:${o?.messageId}`);
      return { key: { id: o!.messageId! }, message: { conversation: c.text } };
    });
    const port = selfPort(() => sock as never, { jid: '910000000000@s.whatsapp.net', lid: '123456789@lid' }, sent, { beforeSend, cache });
    expect(port.ownJid).toBe('910000000000@s.whatsapp.net');
    expect(port.ownLid).toBe('123456789@lid');
    const id = await port.sendToSelf('hi');
    expect(id).toMatch(/^[0-9A-F]{10,}$/);
    expect(order).toEqual([`pre:${id}`, `send:${id}`]);
    expect(sock.sendMessage).toHaveBeenCalledTimes(1);
    expect(sock.sendMessage).toHaveBeenCalledWith('910000000000@s.whatsapp.net', { text: 'hi' }, { messageId: id });
    expect(sent.has(id)).toBe(true);
    expect(cache.get(id)).toEqual({ conversation: 'hi' });
  });

  it('LID-migrated account: the target is still the bare phone JID from sock.user.id, never the LID', async () => {
    // Baileys 7 resolves the phone address to the owner's LID signal sessions itself.
    const sock = fakeSock({ id: '910000000000:12@s.whatsapp.net', lid: '123456789:12@lid' });
    const port = selfPort(() => sock as never, { jid: '910000000000@s.whatsapp.net', lid: '123456789@lid' }, new Set());
    await port.sendToSelf('digest');
    expect(sock.sendMessage).toHaveBeenCalledTimes(1);
    expect(sock.sendMessage.mock.calls[0]![0]).toBe('910000000000@s.whatsapp.net');
  });

  it('refuses when the logged-in phone number changed even if the LID matches', async () => {
    const other = fakeSock({ id: '919999999999:1@s.whatsapp.net', lid: '123456789:1@lid' });
    const port = selfPort(() => other as never, { jid: '910000000000@s.whatsapp.net', lid: '123456789@lid' }, new Set());
    await expect(port.sendToSelf('x')).rejects.toThrow(/refusing/);
    expect(other.sendMessage).not.toHaveBeenCalled();
  });

  it('exposes no other send method', () => {
    const port = selfPort(() => fakeSock() as never, { jid: '910000000000@s.whatsapp.net', lid: null }, new Set());
    expect(Object.keys(port).filter((k) => /send/i.test(k))).toEqual(['sendToSelf']);
  });

  it('refuses to send when disconnected or when the account changed', async () => {
    const own = { jid: '910000000000@s.whatsapp.net', lid: null };
    await expect(selfPort(() => null, own, new Set()).sendToSelf('x')).rejects.toThrow(/not connected/);
    const other = fakeSock({ id: '919999999999:1@s.whatsapp.net' });
    await expect(selfPort(() => other as never, own, new Set()).sendToSelf('x')).rejects.toThrow(/refusing/);
    expect(other.sendMessage).not.toHaveBeenCalled();
  });

  it('lists groups via groupFetchAllParticipating', async () => {
    const port = selfPort(() => fakeSock() as never, { jid: '910000000000@s.whatsapp.net', lid: null }, new Set());
    expect(await port.listGroups()).toEqual([
      { id: 'g1@g.us', name: 'Sharma Website' },
      { id: 'g2@g.us', name: 'g2@g.us' },
    ]);
  });
});

describe('nextBackoff', () => {
  it('doubles from 1s and caps at 60s', () => {
    expect(nextBackoff(0)).toBe(1000);
    expect(nextBackoff(1000)).toBe(2000);
    expect(nextBackoff(32000)).toBe(60000);
    expect(nextBackoff(60000)).toBe(60000);
  });
});

describe('disconnectAction', () => {
  it('exits on logout (2) and on replaced / mismatch (3); reconnects otherwise', () => {
    expect(disconnectAction(DisconnectReason.loggedOut)).toEqual({ kind: 'exit', exitCode: 2, message: 'LOGGED OUT — re-link required' });
    expect(disconnectAction(DisconnectReason.connectionReplaced)).toEqual({ kind: 'exit', exitCode: 3, message: 'Another instance is using this WhatsApp link' });
    expect(disconnectAction(DisconnectReason.multideviceMismatch)).toMatchObject({ kind: 'exit', exitCode: 3 });
    for (const c of [DisconnectReason.restartRequired, DisconnectReason.connectionLost, DisconnectReason.connectionClosed, 403, 503, undefined]) {
      expect(disconnectAction(c)).toEqual({ kind: 'reconnect' });
    }
  });

  it('reconnects on 500 (Baileys maps every WebSocket error and unknown stream error to badSession)', () => {
    expect(disconnectAction(DisconnectReason.badSession)).toEqual({ kind: 'reconnect' });
    // Even many in a row, once the session has opened in this process (Wi-Fi changes, sleep/wake).
    expect(disconnectAction(DisconnectReason.badSession, { badSessionStreak: 50, everOpened: true })).toEqual({ kind: 'reconnect' });
    expect(disconnectAction(DisconnectReason.badSession, { badSessionStreak: 9, everOpened: false })).toEqual({ kind: 'reconnect' });
  });

  it('exits 3 after 10 consecutive 500s without ever reaching open in this process', () => {
    expect(disconnectAction(DisconnectReason.badSession, { badSessionStreak: 10, everOpened: false }))
      .toMatchObject({ kind: 'exit', exitCode: 3 });
  });
});

describe('SentMessageCache', () => {
  it('keeps the 200 most recently used messages', () => {
    const c = new SentMessageCache();
    for (let i = 0; i < 200; i++) c.set(`m${i}`, { conversation: `t${i}` });
    expect(c.get('m0')).toEqual({ conversation: 't0' }); // touch m0 so m1 is now oldest
    c.set('m200', { conversation: 't200' });
    expect(c.size).toBe(200);
    expect(c.get('m1')).toBeUndefined();
    expect(c.get('m0')).toBeDefined();
    expect(c.get(undefined)).toBeUndefined();
  });
});

describe('socketOptions', () => {
  it('getMessage serves sent messages from the cache for retries', async () => {
    const cache = new SentMessageCache();
    cache.set('A1', { conversation: 'hello' });
    const o = socketOptions({} as never, {} as never, cache);
    expect(await o.getMessage!({ id: 'A1' })).toEqual({ conversation: 'hello' });
    expect(await o.getMessage!({ id: 'nope' })).toBeUndefined();
  });

  it('never announces presence and does not request full history', () => {
    const o = socketOptions({} as never, {} as never);
    expect(o.markOnlineOnConnect).toBe(false);
    expect(o.syncFullHistory).toBe(false);
    expect(o.browser?.[1]).toBe('Desktop');
  });

  it('keeps every QR code on screen for a minute (not 20 seconds)', () => {
    expect(socketOptions({} as never, {} as never).qrTimeout).toBe(60_000);
  });
});

describe('resolveWaVersion (WhatsApp rejects outdated clients with 405)', () => {
  const quiet = { warn: vi.fn(), info: vi.fn() };

  it('uses the current WhatsApp Web version when it can be fetched', async () => {
    const fetcher = vi.fn(async () => ({ version: [2, 3000, 1056653580] as [number, number, number], isLatest: true }));
    expect(await resolveWaVersion({}, fetcher, quiet)).toEqual([2, 3000, 1056653580]);
  });

  it('WA_VERSION env overrides the lookup', async () => {
    const fetcher = vi.fn();
    expect(await resolveWaVersion({ WA_VERSION: '2.3000.1099999999' }, fetcher, quiet)).toEqual([2, 3000, 1099999999]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('falls back to the library default (undefined) when the lookup fails', async () => {
    const fetcher = vi.fn(async () => ({ version: [2, 3000, 1] as [number, number, number], isLatest: false }));
    expect(await resolveWaVersion({}, fetcher, quiet)).toBeUndefined();
    const thrower = vi.fn(async () => { throw new Error('offline'); });
    expect(await resolveWaVersion({}, thrower, quiet)).toBeUndefined();
  });

  it('ignores a malformed WA_VERSION', async () => {
    const fetcher = vi.fn(async () => ({ version: [2, 3000, 5] as [number, number, number], isLatest: true }));
    expect(await resolveWaVersion({ WA_VERSION: 'latest' }, fetcher, quiet)).toEqual([2, 3000, 5]);
  });

  it('passes an abort signal (Baileys 7 fetches with fetch(), which has no timeout option)', async () => {
    const fetcher = vi.fn(async (_o: { signal: AbortSignal }) => ({ version: [2, 3000, 5] as [number, number, number], isLatest: true }));
    await resolveWaVersion({}, fetcher, quiet);
    expect(fetcher.mock.calls[0]![0].signal).toBeInstanceOf(AbortSignal);
  });

  it('socketOptions does not pass the removed printQRInTerminal option', () => {
    expect('printQRInTerminal' in socketOptions({} as never, {} as never)).toBe(false);
  });

  it('socketOptions passes the version through', () => {
    expect(socketOptions({} as never, {} as never, undefined, [2, 3000, 7]).version).toEqual([2, 3000, 7]);
    expect(socketOptions({} as never, {} as never).version).toBeUndefined();
  });
});
