import { existsSync, mkdirSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { pino, type Logger } from 'pino';
import type { Config } from './config.js';
import type { Db } from './db/schema.js';
import { openDb } from './db/schema.js';
import type { LlmClient, WaPort } from './types.js';
import { loadProfile, type Profile } from './profile/profile.js';
import { createLlmClient } from './llm/client.js';
import { createPipeline } from './ingest/pipeline.js';
import type { WaEvent } from './ingest/normalize.js';
import { expireStale } from './items/classify.js';
import type { CommandDeps } from './commands/commands.js';
import { handleOwnerMessage } from './conversation/handle.js';
import { createIntentMatcher } from './conversation/intents.js';
import { createInterview } from './onboarding/interview.js';
import { createPersonaOnboarding, mergePersona } from './onboarding/persona.js';
import { startDigestScheduler } from './digest/scheduler.js';
import { createRouter } from './wa/router.js';
import { isSelfChat, ownIdsFrom } from './wa/events.js';
import { lastDigest, reconcileTrackedChats, recordSentByAgent } from './db/repo.js';
import { createBaileysWa } from './wa/baileys.js';
import cron from 'node-cron';
import { createHealthMonitor, sendHeartbeat, type HealthMonitor } from './health/monitor.js';
import { countMessagesSince } from './db/repo.js';

export const RETRY_INTERVAL_MS = 5 * 60_000;
export const EXPIRE_INTERVAL_MS = 60 * 60_000;
export const CATCH_UP_QUIET_MS = 10 * 60_000;
/** Offline-queue self-chat messages older than this are not answered after a reconnect. */
export const OFFLINE_SELF_MAX_AGE_MS = 60 * 60_000;
const PROFILE_DEBOUNCE_MS = 500;
/** How often to check that WhatsApp still answers. */
const HEALTH_INTERVAL_MS = 5 * 60_000;

/** A connected WhatsApp port. Its only send is `sendToSelf`. */
export interface WaConnection extends WaPort {
  ownLid?: string | null;
  close(): Promise<void>;
  /** Health check: true when WhatsApp answered a tiny query (no message sent). */
  probe?(): Promise<boolean>;
  /** Drop the connection so it reconnects. */
  reconnect?(reason: string): void;
}

export interface DecryptFailureInfo { fromMe: boolean; id: string; messageType: string }

export interface AppDeps {
  cfg: Config;
  db: Db;
  llm: LlmClient;
  logger: Logger;
  /**
   * Connects to WhatsApp; `onEvent` receives normalized events, `hooks.onHistorySet` every history-sync
   * batch, and `hooks.onBeforeSend` each outgoing message id before it is sent.
   */
  connectWa(onEvent: (e: WaEvent) => void, hooks: ConnectHooks): Promise<WaConnection>;
  now?: () => number;
  /** Watch `<dataDir>/profile.yaml` for edits (default true). */
  watchProfile?: boolean;
}

export interface ConnectHooks {
  onHistorySet(): void;
  onBeforeSend(id: string): void;
  onDecryptFailure?(f: DecryptFailureInfo): void;
  onOpen?(): void;
}

export interface AppHandle {
  getProfile(): Profile;
  isCatchingUp(): boolean;
  /** Resolves when all work triggered by events received so far has finished. */
  idle(): Promise<void>;
  stop(): Promise<void>;
}

export async function startAppWith(deps: AppDeps): Promise<AppHandle> {
  const { cfg, db, llm } = deps;
  const log = deps.logger;
  const now = deps.now ?? Date.now;
  const profilePath = join(cfg.dataDir, 'profile.yaml');
  let profile = loadProfile(profilePath);
  // profile.trackedGroups is the source of truth (it may be hand-written); the chats table follows it.
  reconcileTrackedChats(db, profile.trackedGroups);
  const getProfile = (): Profile => profile;
  const setProfile = (p: Profile): void => { profile = p; };

  // ---- catching-up flag: true until no history sync has been seen for 10 minutes ----
  let lastHistoryAt = now();
  const isCatchingUp = (): boolean => now() - lastHistoryAt < CATCH_UP_QUIET_MS;

  // ---- work tracking, so tests (and shutdown) can wait for in-flight handling ----
  const inflight = new Set<Promise<unknown>>();
  const track = (p: Promise<unknown>): void => {
    const q = p.catch((err) => log.error({ err }, 'event handling failed')).finally(() => inflight.delete(q));
    inflight.add(q);
  };

  // ---- WhatsApp connection; events received before it resolves are buffered ----
  let conn: WaConnection | null = null;
  const early: WaEvent[] = [];
  let dispatch: (e: WaEvent) => void = (e) => { early.push(e); };
  let health: HealthMonitor | null = null;
  conn = await deps.connectWa((e) => dispatch(e), {
    onHistorySet: () => { lastHistoryAt = now(); },
    onDecryptFailure: (f) => health?.decryptFailure(f),
    onOpen: () => health?.connectionOpened(),
    // Recorded before the send so the echo can never beat it.
    onBeforeSend: (id) => recordSentByAgent(db, id),
  });
  const wa = conn;

  // Every agent send goes through here: the real port's sendToSelf, remembering the text for the command parser.
  let lastAgentText: string | null = null;
  const agentWa: WaPort = {
    get ownJid() { return wa.ownJid; },
    async sendToSelf(text: string) {
      const id = await wa.sendToSelf(text);
      lastAgentText = text;
      return id;
    },
    listGroups: () => wa.listGroups(),
  };

  const pipeline = createPipeline({ db, llm, profile: getProfile, cfg, now });
  const scheduler = startDigestScheduler({
    db, llm, profile: getProfile, wa: agentWa, isCatchingUp,
    log: (msg, err) => log.error({ err }, msg),
    // The whole digest (not just its last chunk) is the context for a following correction.
    onSent: (content) => { lastAgentText = content; },
  });
  const cmdDeps: CommandDeps = {
    db, llm, wa: agentWa, profilePath, getProfile, setProfile,
    runDigestNow: (w) => scheduler.runNow(w),
    onDigestSettingsChanged: () => scheduler.reschedule(),
  };
  const interview = createInterview({
    llm, wa: agentWa, db, profilePath, getProfile, setProfile,
    log: (msg, err) => log.error({ err, module: 'onboarding' }, msg),
  });
  // The deployment folder is mounted at the data dir, so the operator's persona.md sits next to profile.yaml.
  const persona = createPersonaOnboarding({
    llm, wa: agentWa, db, profilePath, getProfile, setProfile, personaPath: join(cfg.dataDir, 'persona.md'), now,
    log: (msg, err) => log.error({ err, module: 'onboarding' }, msg),
  });
  // Matches any wording of a command by meaning (local embeddings; bank vectors cached in the DB).
  const intents = createIntentMatcher({ db, llm, embedModel: cfg.embedModel, now });
  // Build the phrase bank's vectors now (a minute or so after an update), not on the owner's first message.
  track(intents.warm());
  const router = createRouter({
    db, wa: agentWa, interview, persona, getProfile,
    converse: (m) => handleOwnerMessage({
      ...cmdDeps, now, intents,
      mergePersona: (text) => mergePersona({ ...cmdDeps, now: now() }, text),
      // The last agent message (a digest or a group list) is the context for parsing a setting.
      lastDigestText: () => lastAgentText ?? lastDigest(db)?.content ?? null,
    }, m),
    log: log.child({ module: 'router' }),
  });

  // History is processed one batch at a time so a large backfill does not flood the LLM queue;
  // live messages are handled as they come.
  let historyChain: Promise<void> = Promise.resolve();
  dispatch = (e) => {
    if (e.kind === 'ignore') return;
    if (e.kind === 'message') {
      const own = ownIdsFrom({ id: wa.ownJid, lid: wa.ownLid ?? null });
      if (!isSelfChat(e.msg.chatId, own) && e.msg.fromMe && e.msg.chatId.endsWith('@lid') && !own.lid) {
        log.warn('message from you in a LID-addressed chat, but your own LID is unknown; if this was your self-chat it was not answered');
      }
      if (isSelfChat(e.msg.chatId, own)) {
        // Self-chat goes to the router only: never stored, never classified. Synced history is never
        // answered; offline-queue deliveries (typed while we were down) are, if under an hour old.
        const source = e.source ?? (e.msg.isHistory ? 'history' : 'live');
        if (source === 'history') return;
        if (source === 'offline') {
          if (e.msg.ts < now() - OFFLINE_SELF_MAX_AGE_MS) return;
          track(router.onSelfChatMessage({ ...e.msg, isHistory: false }));
          return;
        }
        track(router.onSelfChatMessage(e.msg));
        return;
      }
      if (e.msg.isHistory) {
        historyChain = historyChain.then(() => pipeline.handle(e)).catch((err) => log.error({ err }, 'history handling failed'));
        track(historyChain);
        return;
      }
    }
    track(pipeline.handle(e));
  };
  for (const e of early.splice(0)) dispatch(e);

  track(router.start());

  // ---- health: connection checks, "can't read your messages" repair/notice, daily heartbeat ----
  // Straight to the port (still recorded as sent-by-agent) so it doesn't replace the command parser's context.
  const notifySelf = async (text: string): Promise<void> => { await wa.sendToSelf(text); };
  health = createHealthMonitor({
    now,
    probe: () => (wa.probe ? wa.probe() : Promise.resolve(true)),
    reconnect: (reason) => wa.reconnect?.(reason),
    notify: notifySelf,
    log: log.child({ module: 'health' }),
  });
  const monitor = health;
  monitor.connectionOpened(); // the first connection just opened
  let checking = false;
  const healthTimer = setInterval(() => {
    if (checking) return;
    checking = true;
    track(monitor.check().finally(() => { checking = false; }));
  }, HEALTH_INTERVAL_MS);
  let heartbeatJob: { stop(): unknown; destroy?(): unknown } | null = null;
  const scheduleHeartbeat = (): void => {
    if (cfg.heartbeatTime === 'off') return;
    const [h, m] = cfg.heartbeatTime.split(':').map(Number);
    let next: { stop(): unknown; destroy?(): unknown };
    try {
      next = cron.schedule(`${m} ${h} * * *`, () => {
      track(sendHeartbeat({
        probe: () => monitor.probe(),
        unreadable: () => monitor.recentDecryptFailures(),
        notify: notifySelf,
        messages24h: () => countMessagesSince(db, now() - 24 * 3_600_000),
        lastDigestAt: () => lastDigest(db)?.sentAt ?? null,
        timezone: getProfile().timezone,
        skip: () => getProfile().onboarding === 'pending',
      }));
    }, { timezone: getProfile().timezone });
    } catch (err) {
      // e.g. a mistyped timezone in profile.yaml: keep the current heartbeat rather than none.
      log.error({ err, timezone: getProfile().timezone }, 'could not schedule the daily heartbeat; keeping the previous schedule');
      return;
    }
    heartbeatJob?.stop();
    heartbeatJob?.destroy?.();
    heartbeatJob = next;
  };
  scheduleHeartbeat();

  // ---- periodic work ----
  let retrying = false;
  const retryTimer = setInterval(() => {
    if (retrying) return;
    retrying = true;
    track(pipeline.retryPending()
      .then((n) => { if (n) log.info({ n }, 'retried pending work'); })
      .finally(() => { retrying = false; }));
  }, RETRY_INTERVAL_MS);
  const expireTimer = setInterval(() => {
    try {
      const n = expireStale(db, getProfile(), now());
      if (n) log.info({ n }, 'items marked stale');
    } catch (err) { log.error({ err }, 'expireStale failed'); }
  }, EXPIRE_INTERVAL_MS);

  // ---- profile file watcher (debounced; keeps the old profile if the new file is invalid) ----
  let watcher: FSWatcher | null = null;
  let reloadTimer: NodeJS.Timeout | null = null;
  // Runs on the router's serial queue so a hand edit never interleaves with a command's profile write.
  const reload = (): void => {
    reloadTimer = null;
    track(router.runExclusive(reloadNow));
  };
  const reloadNow = (): void => {
    if (!existsSync(profilePath)) { log.warn('profile.yaml missing; keeping the current profile'); return; }
    try {
      profile = loadProfile(profilePath);
      reconcileTrackedChats(db, profile.trackedGroups);
      scheduler.reschedule();
      scheduleHeartbeat(); // follows a timezone change
      log.info('profile reloaded');
    } catch (err) {
      log.error({ err }, 'profile.yaml is invalid; keeping the previous profile');
    }
  };
  if (deps.watchProfile ?? true) {
    watcher = watch(cfg.dataDir, (_ev, filename) => {
      if (filename !== 'profile.yaml') return;
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(reload, PROFILE_DEBOUNCE_MS);
    });
    watcher.on('error', (err) => log.error({ err }, 'profile watcher failed'));
  }

  async function idle(): Promise<void> {
    for (;;) {
      await new Promise((r) => setImmediate(r));
      if (inflight.size === 0) return;
      await Promise.allSettled([...inflight]);
    }
  }

  let stopped = false;
  return {
    getProfile,
    isCatchingUp,
    idle,
    async stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(retryTimer);
      clearInterval(expireTimer);
      clearInterval(healthTimer);
      heartbeatJob?.stop();
      heartbeatJob?.destroy?.();
      if (reloadTimer) clearTimeout(reloadTimer);
      watcher?.close();
      scheduler.stop();
      dispatch = () => undefined;
      await idle();
      await wa.close();
    },
  };
}

/** Production wiring: real db, LLM proxy client and Baileys connection. */
export async function startApp(cfg: Config): Promise<void> {
  const logger = pino({ level: process.env.LOG_LEVEL || 'info' });
  mkdirSync(cfg.dataDir, { recursive: true });
  const db = openDb(join(cfg.dataDir, 'agent.db'));
  const llm = createLlmClient(cfg);
  const app = await startAppWith({
    cfg, db, llm, logger,
    connectWa: (onEvent, hooks) => createBaileysWa(cfg, onEvent, {
      logger, onHistorySet: hooks.onHistorySet, onBeforeSend: hooks.onBeforeSend, onDecryptFailure: hooks.onDecryptFailure, onOpen: hooks.onOpen,
    }),
  });
  logger.info('whatsapp agent running');
  const shutdown = (signal: string): void => {
    logger.info({ signal }, 'shutting down');
    app.stop()
      .catch((err) => logger.error({ err }, 'error during shutdown'))
      .finally(() => { db.close(); process.exit(0); });
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}
