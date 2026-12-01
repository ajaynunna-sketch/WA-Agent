/**
 * libsignal (used by Baileys for WhatsApp encryption) prints whole session records with
 * console.info/warn — including private key material — every time a session opens or closes.
 * Those lines must never reach the logs, so drop them and pass everything else through.
 */
const SIGNAL_NOISE = /^(Closing session|Opening session|Removing old closed session|Session already (closed|open)|Closing open session|Closing stale open session|Decrypted message with closed session|Migrating session to)/;

type ConsoleLike = Pick<Console, 'log' | 'info' | 'warn' | 'error'>;

export function quietSignalConsole(target: ConsoleLike = console): void {
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    const original = target[level].bind(target);
    target[level] = (...args: unknown[]) => {
      if (typeof args[0] === 'string' && SIGNAL_NOISE.test(args[0])) return;
      original(...args);
    };
  }
}
