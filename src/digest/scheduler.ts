import cron from 'node-cron';
import type { Db } from '../db/schema.js';
import type { LlmClient, WaPort } from '../types.js';
import type { Profile } from '../profile/profile.js';
import { insertDigest, lastDigest, recordSentByAgent } from '../db/repo.js';
import { buildDigest } from './build.js';

const DAY_MS = 86_400_000;

export interface DigestScheduler { reschedule(): void; runNow(): Promise<void>; stop(): void }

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

  async function run(): Promise<void> {
    const profile = deps.profile();
    const now = Date.now();
    const start = lastDigest(db)?.sentAt ?? now - DAY_MS;
    const chunks = await buildDigest({ db, llm, profile, now }, { start, end: now }, { catchingUp: deps.isCatchingUp() });
    for (const c of chunks) recordSentByAgent(db, await wa.sendToSelf(c));
    const content = chunks.join('\n');
    insertDigest(db, { sentAt: now, periodStart: start, periodEnd: now, trial: profile.trial, content });
    deps.onSent?.(content);
  }
  const serialised = (): Promise<void> => {
    const p = (running ?? Promise.resolve()).catch(() => undefined).then(run);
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
