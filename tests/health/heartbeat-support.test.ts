import { describe, it, expect } from 'vitest';


describe('heartbeat config and message count', () => {
  it('HEARTBEAT_TIME defaults to 08:00, accepts off, rejects garbage', async () => {
    const { loadConfig } = await import('../../src/config.js');
    expect(loadConfig({}).heartbeatTime).toBe('08:00');
    expect(loadConfig({ HEARTBEAT_TIME: 'off' }).heartbeatTime).toBe('off');
    expect(loadConfig({ HEARTBEAT_TIME: '7:05' }).heartbeatTime).toBe('07:05');
    expect(() => loadConfig({ HEARTBEAT_TIME: 'soon' })).toThrow(/HEARTBEAT_TIME/);
  });
  it('countMessagesSince counts only incoming messages after the time', async () => {
    const { openDb } = await import('../../src/db/schema.js');
    const { upsertMessage, countMessagesSince } = await import('../../src/db/repo.js');
    const { makeMsg } = await import('../fakes.js');
    const db = openDb(':memory:');
    upsertMessage(db, makeMsg({ id: 'a', ts: 100 }));
    upsertMessage(db, makeMsg({ id: 'b', ts: 200 }));
    upsertMessage(db, makeMsg({ id: 'c', ts: 300, fromMe: true }));
    expect(countMessagesSince(db, 150)).toBe(1);
  });
});
