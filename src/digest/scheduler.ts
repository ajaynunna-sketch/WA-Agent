import cron from 'node-cron';
import type { Db } from '../db/schema.js';
import type { LlmClient, WaPort } from '../types.js';
import type { Profile } from '../profile/profile.js';
import { deleteDigest, insertDigestWithEntries, lastDigest, recordDigestMessage, recordSentByAgent } from '../db/repo.js';
import { buildDigest } from './build.js';

const HOUR_MS = 3_600_000;

export function windowText(hours: number): string {
  if (hours === 168) return 'the last week';
  if (hours >= 48 && hours % 24 === 0) return `the last ${hours / 24} days`;
  return `the last ${hours} hours`;
}

export interface DigestWindow { sinceHours?: number }
export interface DigestScheduler { reschedule(): void; runNow(w?: DigestWindow): Promise<void>; stop(): void }

export function startDigestScheduler(deps: {
  db: Db; llm: LlmClient; profile: () => Profile; wa: WaPort; isCatchingUp: () => boolean;
  log?: (msg: string, err: unknown) => void;
  /** Called with the whole digest (all chunks) after it was sent. */
  onSent?: (content: string) => void;
}): DigestScheduler {
  const { db, llm, wa } = deps;
  const log = deps.log ?? ((m, e) => console.error(m, e));
  let tasks: { stop(): unknown; destroy?(): unknown }[] = [];
  let running: Promise<void> | null = null;

  async function run(w: DigestWindow = {}): Promise<void> {
    const profile = deps.profile();
    const now = Date.now();
    const hours = w.sinceHours;
    const start = hours ? now - hours * HOUR_MS : lastDigest(db)?.sentAt ?? now - 24 * HOUR_MS;
    const windowLabel = hours ? windowText(hours) : undefined;
    const { chunks, entries } = await buildDigest({ db, llm, profile, now }, { start, end: now }, { catchingUp: deps.isCatchingUp(), windowLabel });
    const content = chunks.join('\n');
    // Stored before sending, so numbers in any chunk that does go out resolve to this digest even if a
    // later chunk fails to send.
    const digestId = insertDigestWithEntries(db, { sentAt: now, periodStart: start, periodEnd: now, trial: profile.trial, content }, entries);
    let sent = 0;
    try {
      for (const c of chunks) {
        const id = await wa.sendToSelf(c);
        recordSentByAgent(db, id);
        recordDigestMessage(db, id, digestId);
        sent++;
      }
    } catch (e) {
      // Nothing reached the owner: forget the digest, so numbers keep pointing at the one they saw
      // and the next digest still covers this period.
      if (sent === 0) deleteDigest(db, digestId);
      throw e;
    }
    deps.onSent?.(content);
  }
  const serialised = (w?: DigestWindow): Promise<void> => {
    const p = (running ?? Promise.resolve()).catch(() => undefined).then(() => run(w));
    running = p;
    return p;
  };

  function clear(): void {
    for (const t of tasks) { t.stop(); t.destroy?.(); }
    tasks = [];
  }

  function reschedule(): void {
    clear();
    const p = deps.profile();
    for (const time of p.digest.times) {
      const [h, m] = time.split(':').map(Number);
      tasks.push(cron.schedule(`${m} ${h} * * *`, async () => {
        const cur = deps.profile();
        // Paused, or still in the onboarding interview (a digest would interleave with its questions).
        if (cur.paused || cur.onboarding === 'pending') return;
        try { await serialised(); } catch (e) { log('[digest] scheduled run failed', e); }
      }, { timezone: p.timezone }));
    }
  }

  reschedule();
  return { reschedule, runNow: serialised, stop: clear };
}
