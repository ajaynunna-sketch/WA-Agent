import { describe, it, expect, vi } from 'vitest';
import { nextBackoff, selfPort, socketOptions } from '../../src/wa/baileys.js';

function fakeSock(user: { id: string; lid?: string } | undefined = { id: '910000000000:5@s.whatsapp.net', lid: '123456789:5@lid' }) {
  return {
    user,
    sendMessage: vi.fn(async (_jid: string, _c: { text: string }) => ({ key: { id: 'OUT1' } })),
    groupFetchAllParticipating: vi.fn(async () => ({
      'g1@g.us': { id: 'g1@g.us', subject: 'Sharma Website' },
      'g2@g.us': { id: 'g2@g.us', subject: '' },
    })),
  };
}

describe('selfPort', () => {
  it('sends only to the phone JID of the logged-in user', async () => {
    const sock = fakeSock();
    const sent = new Set<string>();
    const port = selfPort(() => sock as never, { jid: '910000000000@s.whatsapp.net', lid: '123456789@lid' }, sent);
    expect(port.ownJid).toBe('910000000000@s.whatsapp.net');
    expect(port.ownLid).toBe('123456789@lid');
    expect(await port.sendToSelf('hi')).toBe('OUT1');
    expect(sock.sendMessage).toHaveBeenCalledTimes(1);
    expect(sock.sendMessage).toHaveBeenCalledWith('910000000000@s.whatsapp.net', { text: 'hi' });
    expect(sent.has('OUT1')).toBe(true);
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

describe('socketOptions', () => {
  it('never announces presence and does not request full history', () => {
    const o = socketOptions({} as never, {} as never);
    expect(o.markOnlineOnConnect).toBe(false);
    expect(o.syncFullHistory).toBe(false);
    expect(o.browser?.[1]).toBe('Desktop');
  });
});
