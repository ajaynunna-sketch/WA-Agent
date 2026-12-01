import { describe, it, expect, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { isSignalNoise, quietSignalConsole } from '../../src/util/quiet-console.js';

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

describe('quietSignalConsole vs the installed libsignal', () => {
  // Guards library upgrades: every libsignal console call that passes session state along with a
  // literal message must be filtered. Resolved through Baileys, so it is the copy Baileys really uses.
  const baileysDir = dirname(createRequire(import.meta.url).resolve('@whiskeysockets/baileys/package.json'));
  const libsignalSrc = join(dirname(createRequire(join(baileysDir, 'package.json')).resolve('libsignal/package.json')), 'src');

  it('filters every console line that dumps a session', () => {
    const dumps: string[] = [];
    for (const f of readdirSync(libsignalSrc).filter((n) => n.endsWith('.js'))) {
      const src = readFileSync(join(libsignalSrc, f), 'utf8');
      for (const line of src.split('\n')) {
        if (line.trim().startsWith('//')) continue;
        const m = /console\.(?:log|info|warn|error|debug)\(\s*["'`]([^"'`]+)["'`]\s*,\s*(\w+)/.exec(line);
        if (m && /session/i.test(m[2]!)) dumps.push(m[1]!);
      }
    }
    expect(dumps.length).toBeGreaterThanOrEqual(3); // Closing / Opening / Removing old closed session
    for (const msg of dumps) expect(isSignalNoise(msg), msg).toBe(true);
  });
});
