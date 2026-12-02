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
    for (let i = 0; i < 10; i++) s.m.decryptFailure(false);
    expect(s.deps.reconnect).not.toHaveBeenCalled();
    expect(s.deps.notify).not.toHaveBeenCalled();
  });
  it('first repairs by reconnecting, then asks the owner to re-link if it keeps failing', () => {
    const s = setup();
    for (let i = 0; i < 3; i++) s.m.decryptFailure(true);
    expect(s.deps.reconnect).toHaveBeenCalledTimes(1);
    expect(s.deps.notify).not.toHaveBeenCalled();
    s.tick(3 * 60_000);
    for (let i = 0; i < 3; i++) s.m.decryptFailure(true);
    expect(s.deps.notify).toHaveBeenCalledWith(RELINK_TEXT);
    // no repeat alert within the cooldown
    s.tick(60_000);
    for (let i = 0; i < 3; i++) s.m.decryptFailure(true);
    expect(s.deps.notify).toHaveBeenCalledTimes(1);
  });
  it('spread-out failures (older than the window) do not trigger anything', () => {
    const s = setup();
    s.m.decryptFailure(true); s.tick(11 * 60_000);
    s.m.decryptFailure(true); s.tick(11 * 60_000);
    s.m.decryptFailure(true);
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
      messages24h: () => 5, lastDigestAt: () => null, timezone: 'Asia/Kolkata', skip: () => false,
    });
    expect(sent).toEqual(['✅ All good — connected to WhatsApp. 5 messages in the last 24 hours. No digest sent yet.']);
  });
  it('sends nothing while onboarding is pending', async () => {
    const { sendHeartbeat } = await import('../../src/health/monitor.js');
    const sent: string[] = [];
    await sendHeartbeat({ probe: async () => true, notify: async (t) => { sent.push(t); }, messages24h: () => 0, lastDigestAt: () => null, timezone: 'Asia/Kolkata', skip: () => true });
    expect(sent).toEqual([]);
  });
});
