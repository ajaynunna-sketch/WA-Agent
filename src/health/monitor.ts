import { formatWhen } from '../ask/answer.js';

/**
 * Keeps the assistant from going silently deaf:
 * - every few minutes it asks WhatsApp a tiny question (no message is sent); if there is no answer,
 *   it reconnects, and logs an error after three misses in a row;
 * - if it repeatedly can't decrypt messages from the owner's own phone (the encryption link is out of
 *   step), it first reconnects, and if that doesn't help it tells the owner to re-link.
 */
export const RELINK_TEXT = [
  '⚠️ I can\'t read your messages right now — the encrypted link between your phone and me is out of step.',
  'Please re-link me:',
  '1. On your phone: WhatsApp → Settings → Linked devices → tap me → Log out.',
  '2. On the Mac, follow "If it stops → Exit code 2" in the README (delete deployments/<your name>/auth, start me again, scan the QR code).',
  'Your settings, rules and history are kept.',
].join('\n');

export interface HealthDeps {
  now(): number;
  /** Resolves true when WhatsApp answered a tiny query. */
  probe(): Promise<boolean>;
  reconnect(reason: string): void;
  notify(text: string): Promise<void>;
  log: { info(obj: object, msg?: string): void; warn(obj: object, msg?: string): void; error(obj: object, msg?: string): void };
}

export interface HealthOptions {
  probeTimeoutMs?: number;
  decryptWindowMs?: number;
  decryptThreshold?: number;
  /** After a repair attempt, failures within this time mean the repair didn't work. */
  repairWindowMs?: number;
  alertCooldownMs?: number;
}

export interface HealthMonitor {
  /** Run one connection check (call every few minutes). */
  check(): Promise<void>;
  /** Report one message that couldn't be decrypted; `fromMe` = sent from the owner's own phone. */
  decryptFailure(fromMe: boolean): void;
  connected(): boolean;
}

export function createHealthMonitor(deps: HealthDeps, opts: HealthOptions = {}): HealthMonitor {
  const probeTimeoutMs = opts.probeTimeoutMs ?? 30_000;
  const window = opts.decryptWindowMs ?? 10 * 60_000;
  const threshold = opts.decryptThreshold ?? 3;
  const repairWindow = opts.repairWindowMs ?? 60 * 60_000;
  const cooldown = opts.alertCooldownMs ?? 6 * 60 * 60_000;

  let misses = 0;
  let lastOk = true;
  let failures: number[] = [];
  let repairedAt: number | null = null;
  let alertedAt: number | null = null;

  async function probeWithTimeout(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((r) => { timer = setTimeout(() => r(false), probeTimeoutMs); });
    try {
      return await Promise.race([deps.probe().catch(() => false), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    async check() {
      const ok = await probeWithTimeout();
      lastOk = ok;
      if (ok) { misses = 0; return; }
      misses += 1;
      deps.log.warn({ misses }, 'health check: WhatsApp did not answer; reconnecting');
      deps.reconnect('health check: WhatsApp did not answer');
      if (misses === 3) deps.log.error({ misses }, 'WhatsApp has not answered three health checks in a row');
    },

    decryptFailure(fromMe) {
      if (!fromMe) return; // other people's messages heal through WhatsApp's own retries
      const now = deps.now();
      failures = [...failures.filter((t) => now - t <= window), now];
      if (failures.length < threshold) return;
      failures = [];
      if (repairedAt === null || now - repairedAt > repairWindow) {
        repairedAt = now;
        deps.log.warn({}, 'cannot decrypt messages from your phone; reconnecting to repair the session');
        deps.reconnect('repeated decrypt failures from the owner\'s phone');
        return;
      }
      if (alertedAt !== null && now - alertedAt < cooldown) return;
      alertedAt = now;
      deps.log.error({}, 'still cannot decrypt messages from your phone after reconnecting — re-link required');
      void deps.notify(RELINK_TEXT).catch((err) => deps.log.error({ err }, 'could not send the re-link notice'));
    },

    connected: () => lastOk,
  };
}

export function heartbeatText(s: { connected: boolean; messages24h: number; lastDigestAt: number | null; timezone: string }): string {
  const head = s.connected
    ? '✅ All good — connected to WhatsApp.'
    : '⚠️ I\'m running, but WhatsApp didn\'t answer my check just now.';
  const count = `${s.messages24h} message${s.messages24h === 1 ? '' : 's'} in the last 24 hours.`;
  const digest = s.lastDigestAt === null ? 'No digest sent yet.' : `Last digest: ${formatWhen(s.lastDigestAt, s.timezone)}.`;
  return `${head} ${count} ${digest}`;
}

export async function sendHeartbeat(d: {
  probe(): Promise<boolean>;
  notify(text: string): Promise<void>;
  messages24h(): number;
  lastDigestAt(): number | null;
  timezone: string;
  /** True while setup (onboarding) is still running. */
  skip(): boolean;
}): Promise<void> {
  if (d.skip()) return;
  const connected = await d.probe().catch(() => false);
  await d.notify(heartbeatText({ connected, messages24h: d.messages24h(), lastDigestAt: d.lastDigestAt(), timezone: d.timezone }));
}
