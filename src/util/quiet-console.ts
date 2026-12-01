/**
 * libsignal (used by Baileys for WhatsApp encryption) prints whole session records with
 * console.info/warn — including private key material — every time a session opens or closes.
 * Those lines must never reach the logs, so drop them and pass everything else through.
 * Baileys 7.0.0-rc14 still uses libsignal (6.0.0 from npm, same session_record.js messages); its
 * new whatsapp-rust-bridge dependency only does hashing/app-state keys and prints no sessions.
 */
const SIGNAL_NOISE = /^(Closing session|Opening session|Removing old closed session|Session already (closed|open)|Closing open session|Closing stale open session|Decrypted message with closed session|Migrating session to)/;

/** True for a console line libsignal prints with a session record (or other session state) attached. */
export function isSignalNoise(first: unknown): boolean {
  return typeof first === 'string' && SIGNAL_NOISE.test(first);
}

type ConsoleLike = Pick<Console, 'log' | 'info' | 'warn' | 'error'>;

export function quietSignalConsole(target: ConsoleLike = console): void {
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    const original = target[level].bind(target);
    target[level] = (...args: unknown[]) => {
      if (isSignalNoise(args[0])) return;
      original(...args);
    };
  }
}
