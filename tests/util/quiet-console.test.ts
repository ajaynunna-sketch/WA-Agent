import { describe, it, expect, vi } from 'vitest';
import { quietSignalConsole } from '../../src/util/quiet-console.js';

describe('quietSignalConsole', () => {
  it('drops libsignal session dumps (they contain key material) and keeps other output', () => {
    const orig = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const sink = { ...orig };
    quietSignalConsole(sink);
    sink.info('Closing session:', { privKey: Buffer.from([1]) });
    sink.info('Opening session:', {});
    sink.info('Removing old closed session:', {});
    sink.warn('Session already closed', {});
    sink.warn('Session already open');
    sink.warn('Closing open session in favor of incoming prekey bundle');
    sink.warn('Decrypted message with closed session.');
    sink.info('Migrating session to:', 2);
    sink.log('Closing session:', {});
    sink.error('Opening session:', {});
    expect(orig.info).not.toHaveBeenCalled();
    expect(orig.warn).not.toHaveBeenCalled();
    expect(orig.log).not.toHaveBeenCalled();
    expect(orig.error).not.toHaveBeenCalled();

    sink.warn('real warning');
    sink.info('real info', 1);
    sink.error(new Error('boom'));
    expect(orig.warn).toHaveBeenCalledWith('real warning');
    expect(orig.info).toHaveBeenCalledWith('real info', 1);
    expect(orig.error).toHaveBeenCalledTimes(1);
  });
});
