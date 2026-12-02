import { describe, it, expect, vi } from 'vitest';
import { createHealthMonitor, RELINK_TEXT, heartbeatText } from '../../src/health/monitor.js';

function setup(probeResults: boolean[] = []) {
  let clock = 1_800_000_000_000;
  const deps = {
    now: () => clock,
    probe: vi.fn(async () => probeResults.shift() ?? true),
    reconnect: vi.fn(),
    notify: vi.fn(async () => {}),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  const m = createHealthMonitor(deps);
  return { m, deps, tick: (ms: number) => { clock += ms; } };
}

describe('health monitor: quiet connection', () => {
  it('a healthy probe does nothing', async () => {
    const s = setup([true]);
    await s.m.check();
    expect(s.deps.reconnect).not.toHaveBeenCalled();
  });
  it('a failed probe reconnects; three in a row is logged as an error', async () => {
    const s = setup([false, false, false]);
    await s.m.check(); await s.m.check(); await s.m.check();
    expect(s.deps.reconnect).toHaveBeenCalledTimes(3);
    expect(s.deps.log.error).toHaveBeenCalledTimes(1);
  });
  it('a probe that hangs counts as failed', async () => {
    const s = setup();
    s.deps.probe.mockImplementationOnce(() => new Promise<boolean>(() => {}));
    const m = createHealthMonitor({ ...s.deps }, { probeTimeoutMs: 10 });
    await m.check();
    expect(s.deps.reconnect).toHaveBeenCalledWith(expect.stringContaining('did not answer'));
  });
});

describe('health monitor: cannot read the owner\'s messages', () => {
  it('ignores decrypt failures of other people\'s messages', () => {
    const s = setup();
    for (let i = 0; i < 10; i++) s.m.decryptFailure({ fromMe: false, id: `o${i}`, messageType: 'msg' });
    expect(s.deps.reconnect).not.toHaveBeenCalled();
    expect(s.deps.notify).not.toHaveBeenCalled();
  });
  it('first repairs by reconnecting, then asks the owner to re-link if it keeps failing', () => {
    const s = setup();
    for (let i = 0; i < 3; i++) s.m.decryptFailure({ fromMe: true, id: `${Math.random()}`, messageType: 'msg' });
    expect(s.deps.reconnect).toHaveBeenCalledTimes(1);
    expect(s.deps.notify).not.toHaveBeenCalled();
    s.tick(3 * 60_000);
    for (let i = 0; i < 3; i++) s.m.decryptFailure({ fromMe: true, id: `${Math.random()}`, messageType: 'msg' });
    expect(s.deps.notify).toHaveBeenCalledWith(RELINK_TEXT);
    // no repeat alert within the cooldown
    s.tick(60_000);
    for (let i = 0; i < 3; i++) s.m.decryptFailure({ fromMe: true, id: `${Math.random()}`, messageType: 'msg' });
    expect(s.deps.notify).toHaveBeenCalledTimes(1);
  });
  it('spread-out failures (older than the window) do not trigger anything', () => {
    const s = setup();
    s.m.decryptFailure({ fromMe: true, id: 'a', messageType: 'msg' }); s.tick(11 * 60_000);
    s.m.decryptFailure({ fromMe: true, id: 'b', messageType: 'msg' }); s.tick(11 * 60_000);
    s.m.decryptFailure({ fromMe: true, id: 'c', messageType: 'msg' });
    expect(s.deps.reconnect).not.toHaveBeenCalled();
  });
});

describe('heartbeatText', () => {
  it('reports connection, message count and last digest', () => {
    const t = heartbeatText({ connected: true, messages24h: 142, lastDigestAt: Date.UTC(2026, 11, 1, 15, 0), timezone: 'Asia/Kolkata' });
    expect(t).toBe('✅ All good — connected to WhatsApp. 142 messages in the last 24 hours. Last digest: 1 Dec, 20:30.');
  });
  it('says when there was no digest and when the probe failed', () => {
    expect(heartbeatText({ connected: false, messages24h: 0, lastDigestAt: null, timezone: 'Asia/Kolkata' }))
      .toBe('⚠️ I\'m running, but WhatsApp didn\'t answer my check just now. 0 messages in the last 24 hours. No digest sent yet.');
  });
});

describe('sendHeartbeat', () => {
  it('probes, counts messages and sends the text to self', async () => {
    const { sendHeartbeat } = await import('../../src/health/monitor.js');
    const sent: string[] = [];
    await sendHeartbeat({
      probe: async () => true, notify: async (t) => { sent.push(t); },
      messages24h: () => 5, lastDigestAt: () => null, timezone: 'Asia/Kolkata', skip: () => false, unreadable: () => 0,
    });
    expect(sent).toEqual(['✅ All good — connected to WhatsApp. 5 messages in the last 24 hours. No digest sent yet.']);
  });
  it('sends nothing while onboarding is pending', async () => {
    const { sendHeartbeat } = await import('../../src/health/monitor.js');
    const sent: string[] = [];
    await sendHeartbeat({ probe: async () => true, notify: async (t) => { sent.push(t); }, messages24h: () => 0, lastDigestAt: () => null, timezone: 'Asia/Kolkata', skip: () => true, unreadable: () => 0 });
    expect(sent).toEqual([]);
  });
});

describe('health monitor: no false alarms', () => {
  it('one message failing repeatedly (WhatsApp retries) counts once', () => {
    const s = setup();
    for (let i = 0; i < 5; i++) s.m.decryptFailure({ fromMe: true, id: 'SAME', messageType: 'msg' });
    expect(s.deps.reconnect).not.toHaveBeenCalled();
  });
  it('group (sender-key) failures are ignored', () => {
    const s = setup();
    for (let i = 0; i < 5; i++) s.m.decryptFailure({ fromMe: true, id: `g${i}`, messageType: 'skmsg' });
    expect(s.deps.reconnect).not.toHaveBeenCalled();
  });
  it('failures in the first minutes after (re)connecting are ignored', () => {
    const s = setup();
    s.m.connectionOpened();
    for (let i = 0; i < 5; i++) s.m.decryptFailure({ fromMe: true, id: `x${i}`, messageType: 'msg' });
    expect(s.deps.reconnect).not.toHaveBeenCalled();
    s.tick(6 * 60_000);
    for (let i = 0; i < 3; i++) s.m.decryptFailure({ fromMe: true, id: `y${i}`, messageType: 'msg' });
    expect(s.deps.reconnect).toHaveBeenCalledTimes(1);
  });
  it('probe() applies the timeout and reports recent unreadable messages', async () => {
    const s = setup();
    s.deps.probe.mockImplementationOnce(() => new Promise<boolean>(() => {}));
    const m = createHealthMonitor({ ...s.deps }, { probeTimeoutMs: 10 });
    expect(await m.probe()).toBe(false);
    m.decryptFailure({ fromMe: true, id: 'z1', messageType: 'msg' });
    expect(m.recentDecryptFailures()).toBe(1);
  });
});

describe('heartbeat mentions unreadable messages', () => {
  it('warns instead of saying all good', () => {
    expect(heartbeatText({ connected: true, messages24h: 3, lastDigestAt: null, timezone: 'Asia/Kolkata', unreadable: 2 }))
      .toBe("⚠️ Connected, but I couldn't read 2 of your recent messages. If I don't answer you, please re-link me (README: \"If it stops\"). 3 messages in the last 24 hours. No digest sent yet.");
  });
});

describe('heartbeat count ignores the post-connect grace period', () => {
  it('failures right after (re)connecting are not reported in the heartbeat', () => {
    const s = setup();
    s.m.connectionOpened();
    s.m.decryptFailure({ fromMe: true, id: 'early', messageType: 'msg' });
    expect(s.m.recentDecryptFailures()).toBe(0);
  });
  it('failures without an id are still counted separately', () => {
    const s = setup();
    for (let i = 0; i < 3; i++) s.m.decryptFailure({ fromMe: true, id: '', messageType: 'msg' });
    expect(s.deps.reconnect).toHaveBeenCalledTimes(1);
  });
});
