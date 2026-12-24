import { join } from 'node:path';
import makeWASocket, {
  Browsers, DisconnectReason, fetchLatestWaWebVersion, generateMessageIDV2, jidNormalizedUser, useMultiFileAuthState,
  type AuthenticationState, type proto, type UserFacingSocketConfig, type WASocket,
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import type { Logger } from 'pino';
import type { Config } from '../config.js';
import type { WaPort } from '../types.js';
import type { WaEvent } from '../ingest/normalize.js';
import { retryAwareLogger } from './retry-logger.js';
import { GroupNames, contactsFrom, handleHistorySet, handleUpsert, ownIdsFrom, type OwnIds } from './events.js';

/**
 * This is the only module that talks to WhatsApp. Its one outbound path is `sendToSelf`, which
 * sends to the logged-in account's own phone JID. There is deliberately no general send.
 * Never call readMessages / sendReceipt / sendPresenceUpdate from here.
 */

export interface SelfPort extends WaPort { ownLid: string | null }
export type WaConnectionHandle = SelfPort & {
  close(): Promise<void>;
  /** Asks WhatsApp a tiny question (no message is sent); true when it answered. */
  probe(): Promise<boolean>;
  /** Drops the current connection; the normal close handling reconnects. */
  reconnect(reason: string): void;
};

type SockLike = Pick<WASocket, 'user' | 'sendMessage' | 'groupFetchAllParticipating'>;

const MIN_BACKOFF = 1000;
const MAX_BACKOFF = 60_000;
const SENT_MEMORY = 200;

export function nextBackoff(prev: number): number {
  return prev <= 0 ? MIN_BACKOFF : Math.min(prev * 2, MAX_BACKOFF);
}

/** What to do when the connection closes with a given status code. */
export type DisconnectAction = { kind: 'reconnect' } | { kind: 'exit'; exitCode: number; message: string };

/** Consecutive 500s (with no 'open' since) after which we give up, if the session never opened in this process. */
export const BAD_SESSION_GIVE_UP = 10;

export interface DisconnectContext {
  /** Consecutive closes with status 500, including this one, since the last 'open'. */
  badSessionStreak: number;
  /** Whether the connection has reached 'open' at least once in this process. */
  everOpened: boolean;
}

/**
 * Baileys (6.7.24 and 7.0.0-rc14 alike) reports every WebSocket error and every unknown stream error as 500 (badSession)
 * (Utils/generics.js getCodeFromWSError / getErrorCodeFromStreamError), so a Wi-Fi change or a
 * sleep/wake looks like a "bad session". 500 therefore reconnects with backoff; we only give up on
 * it when it repeats BAD_SESSION_GIVE_UP times and the session never opened in this process.
 */
export function disconnectAction(
  statusCode: number | undefined, ctx: DisconnectContext = { badSessionStreak: 1, everOpened: true },
): DisconnectAction {
  switch (statusCode) {
    case DisconnectReason.loggedOut:
      return { kind: 'exit', exitCode: 2, message: 'LOGGED OUT — re-link required' };
    case DisconnectReason.connectionReplaced:
      return { kind: 'exit', exitCode: 3, message: 'Another instance is using this WhatsApp link' };
    case DisconnectReason.multideviceMismatch:
      return { kind: 'exit', exitCode: 3, message: 'WhatsApp multi-device mismatch — re-link required' };
    case DisconnectReason.badSession:
      if (!ctx.everOpened && ctx.badSessionStreak >= BAD_SESSION_GIVE_UP) {
        return { kind: 'exit', exitCode: 3, message: `WhatsApp connection failed ${ctx.badSessionStreak} times in a row and never opened — the saved session may be bad` };
      }
      return { kind: 'reconnect' };
    default:
      return { kind: 'reconnect' };
  }
}

/** Bounded LRU of messages we sent, so Baileys can answer the phone's retry requests. */
export class SentMessageCache {
  private map = new Map<string, proto.IMessage>();
  constructor(private readonly max = SENT_MEMORY) {}
  set(id: string, msg: proto.IMessage): void {
    this.map.delete(id);
    this.map.set(id, msg);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value!);
  }
  get(id: string | null | undefined): proto.IMessage | undefined {
    if (!id) return undefined;
    const m = this.map.get(id);
    if (m) { this.map.delete(id); this.map.set(id, m); }
    return m;
  }
  get size(): number { return this.map.size; }
}

export type WaVersion = [number, number, number];

/** WhatsApp answers 405 ("Connection Failure") when the client announces an outdated web version. */
export const OUTDATED_VERSION_CODE = 405;

/** Baileys 7's fetchLatestWaWebVersion takes fetch RequestInit options (it used axios with `timeout` in 6.x). */
type VersionFetcher = (opts: { signal: AbortSignal }) => Promise<{ version: WaVersion; isLatest: boolean }>;

/**
 * Picks the WhatsApp Web version to announce. The version bundled with Baileys goes stale and
 * WhatsApp then refuses the connection with 405 before any QR code is shown. Order: WA_VERSION env
 * ("2.3000.1056653580"), then the live version from web.whatsapp.com (a plain GET, no user data),
 * then undefined (Baileys' bundled default).
 */
export async function resolveWaVersion(
  env: Record<string, string | undefined> = process.env,
  fetcher: VersionFetcher = fetchLatestWaWebVersion as unknown as VersionFetcher,
  log: Pick<Logger, 'warn' | 'info'> = console as unknown as Pick<Logger, 'warn' | 'info'>,
): Promise<WaVersion | undefined> {
  const forced = env.WA_VERSION?.trim();
  if (forced) {
    const parts = forced.split('.').map(Number);
    if (parts.length === 3 && parts.every((n) => Number.isInteger(n) && n >= 0)) return parts as WaVersion;
    log.warn({ WA_VERSION: forced }, 'ignoring malformed WA_VERSION (expected like 2.3000.1056653580)');
  }
  try {
    const r = await fetcher({ signal: AbortSignal.timeout(10_000) });
    if (r.isLatest && Array.isArray(r.version) && r.version.length === 3) {
      log.info({ version: r.version.join('.') }, 'using current WhatsApp Web version');
      return r.version;
    }
  } catch { /* fall through */ }
  log.warn('could not look up the current WhatsApp Web version; using the library default');
  return undefined;
}

/** How long each linking QR code is shown before WhatsApp's next one replaces it. */
export const QR_TIMEOUT_MS = 60_000;

export function socketOptions(
  auth: AuthenticationState, logger: UserFacingSocketConfig['logger'], cache: SentMessageCache = new SentMessageCache(),
  version?: WaVersion,
): UserFacingSocketConfig {
  return {
    ...(version ? { version } : {}),
    auth,
    logger,
    browser: Browsers.macOS('Desktop'),
    markOnlineOnConnect: false,
    // Each QR code stays valid for a minute; the library's default replaces it every 20 seconds.
    qrTimeout: QR_TIMEOUT_MS,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    getMessage: async (key) => cache.get(key.id),
  };
}

export interface SelfPortHooks {
  /** Called with the pre-generated id BEFORE the message is sent (e.g. recordSentByAgent), closing the echo race. */
  beforeSend?: (id: string) => void;
  cache?: SentMessageCache;
}

/**
 * The WaPort over whichever socket is current. `sent` remembers ids we sent so their echoes are
 * dropped; ids are generated and registered before sending.
 */
export function selfPort(getSock: () => SockLike | null, own: OwnIds, sent: Set<string>, hooks: SelfPortHooks = {}): SelfPort {
  return {
    ownJid: own.jid,
    get ownLid() { return own.lid; }, // the LID can arrive after the first connection
    async sendToSelf(text: string): Promise<string> {
      const sock = getSock();
      if (!sock?.user?.id) throw new Error('WhatsApp not connected');
      // Target: the owner's bare phone JID, derived only from sock.user. For LID-migrated accounts
      // Baileys 7 still encrypts for the owner's other devices under their LID signal sessions:
      // its signal storage maps every PN address to the LID (Signal/libsignal.js resolveLIDSignalAddress),
      // session fetches go out by LID (messages-send.js assertSessions), and our own PN<->LID mapping is
      // stored on connect (socket.js). Baileys 6.7.24 used PN sessions here, so the phone showed
      // "Waiting for this message".
      const self = jidNormalizedUser(sock.user.id);
      if (self !== own.jid) throw new Error('refusing to send: logged-in account changed');
      const id = generateMessageIDV2(sock.user.id);
      sent.add(id);
      if (sent.size > SENT_MEMORY) sent.delete(sent.values().next().value!);
      hooks.beforeSend?.(id);
      const res = await sock.sendMessage(self, { text }, { messageId: id });
      if (res?.message) hooks.cache?.set(id, res.message);
      return id;
    },
    async listGroups() {
      const sock = getSock();
      if (!sock) throw new Error('WhatsApp not connected');
      const all = await sock.groupFetchAllParticipating();
      return Object.values(all).map((g) => ({ id: g.id, name: g.subject || g.id }));
    },
  };
}

export interface BaileysOptions {
  logger: Logger;
  onHistorySet?: () => void;
  /** Called with each outgoing message id before it is sent (the app records it as sent-by-agent). */
  onBeforeSend?: (id: string) => void;
  /**
   * Called when the session cannot continue (logged out: 2; replaced / mismatch / repeated 500s that never opened: 3).
   * Defaults to logging fatal and exiting with that code.
   */
  onFatal?: (exitCode: number, message: string) => void;
  /** A message couldn't be decrypted (see RetryLoggerHooks). */
  onDecryptFailure?: (f: { fromMe: boolean; id: string; messageType: string }) => void;
  /** The connection (re)opened. */
  onOpen?: () => void;
}

/** Connects (showing a QR code if needed) and resolves once the first connection is open. */
export async function createBaileysWa(
  cfg: Config, onEvent: (e: WaEvent) => void, opts: BaileysOptions,
): Promise<WaConnectionHandle> {
  const log = opts.logger.child({ module: 'wa' });
  // Typed (no cast) so a change to Baileys' ILogger breaks the build instead of failing at runtime.
  const baileysLogger: NonNullable<UserFacingSocketConfig['logger']> = retryAwareLogger(opts.logger.child({ module: 'baileys' }), { onDecryptFailure: opts.onDecryptFailure });
  const { state, saveCreds } = await useMultiFileAuthState(join(cfg.dataDir, 'auth'));
  const names = new GroupNames();
  const sentIds = new Set<string>();
  const sentCache = new SentMessageCache();
  let sock: WASocket | null = null;
  let own: OwnIds | null = null;
  let backoff = 0;
  let badSessionStreak = 0;
  let everOpened = false;
  let closed = false;
  let retryTimer: NodeJS.Timeout | null = null;
  let waVersion = await resolveWaVersion(process.env, undefined, log);
  // Credential saves are chained so they never overlap; close() and fatal exits wait for them.
  let credsChain: Promise<void> = Promise.resolve();
  const queueSaveCreds = (): void => {
    credsChain = credsChain.then(saveCreds).catch((err) => log.error({ err }, 'saving WhatsApp credentials failed'));
  };
  const fatal = (exitCode: number, message: string): void => {
    if (opts.onFatal) { opts.onFatal(exitCode, message); return; }
    log.fatal(message);
    void credsChain.finally(() => process.exit(exitCode));
  };

  let resolveOpen!: (o: OwnIds) => void;
  const opened = new Promise<OwnIds>((r) => { resolveOpen = r; });

  const emit = (events: WaEvent[]): void => {
    for (const e of events) {
      try { onEvent(e); } catch (err) { log.error({ err }, 'event handler failed'); }
    }
  };

  async function refreshGroups(s: WASocket): Promise<void> {
    try { names.setAll(await s.groupFetchAllParticipating()); } catch (err) { log.warn({ err }, 'could not load groups'); }
  }

  const looked = new Set<string>(); // unknown groups already looked up once
  async function refreshGroup(s: WASocket, id: string): Promise<void> {
    try { names.set(id, (await s.groupMetadata(id)).subject); } catch (err) { log.debug({ err, id }, 'group metadata failed'); }
  }

  function connect(): void {
    const s = makeWASocket(socketOptions(state, baileysLogger, sentCache, waVersion));
    sock = s;
    s.ev.on('creds.update', queueSaveCreds);
    s.ev.on('connection.update', (u) => {
      if (u.qr) {
        log.info('scan this QR code with WhatsApp > Linked devices');
        qrcode.generate(u.qr, { small: true });
      }
      if (u.connection === 'open') {
        backoff = 0;
        badSessionStreak = 0;
        everOpened = true;
        if (!s.user?.id) return;
        const ids = ownIdsFrom({ id: jidNormalizedUser(s.user.id), lid: s.user.lid });
        if (own && own.jid !== ids.jid) log.error('connected account differs from the first one; sends are blocked');
        own ??= ids;
        if (!own.lid && ids.lid && ids.jid === own.jid) own.lid = ids.lid;
        log.info({ selfChatIds: own.lid ? 'phone+lid' : 'phone-only' }, 'connected');
        try { opts.onOpen?.(); } catch { /* ignore */ }
        void refreshGroups(s);
        resolveOpen(own);
      }
      if (u.connection === 'close') {
        if (sock === s) sock = null;
        const code = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        if (closed) return;
        badSessionStreak = code === DisconnectReason.badSession ? badSessionStreak + 1 : 0;
        const action = disconnectAction(code, { badSessionStreak, everOpened });
        if (action.kind === 'exit') { closed = true; fatal(action.exitCode, action.message); return; }
        backoff = nextBackoff(backoff);
        if (code === OUTDATED_VERSION_CODE) {
          log.warn({ code, retryInMs: backoff }, 'WhatsApp refused this client version; looking up the current one before reconnecting');
          retryTimer = setTimeout(() => {
            void resolveWaVersion(process.env, undefined, log).then((v) => { if (v) waVersion = v; }).finally(connect);
          }, backoff);
          return;
        }
        log.warn({ code, retryInMs: backoff }, 'connection closed, reconnecting');
        retryTimer = setTimeout(connect, backoff);
      }
    });
    s.ev.on('messages.upsert', (ev) => {
      if (!own) return;
      // Unknown group: look its name up for later messages.
      for (const m of ev.messages) {
        const jid = m.key?.remoteJid;
        if (jid?.endsWith('@g.us') && !names.has(jid) && !looked.has(jid)) { looked.add(jid); void refreshGroup(s, jid); }
      }
      emit(handleUpsert(ev, own, names, sentIds));
    });
    s.ev.on('messaging-history.set', (ev) => {
      opts.onHistorySet?.();
      if (!own) return;
      emit(handleHistorySet(ev, own, names));
    });
    const onContacts = (cs: Parameters<typeof contactsFrom>[0]): void => {
      if (!own) return;
      const contacts = contactsFrom(cs, own);
      if (contacts.length) emit([{ kind: 'contacts', contacts }]);
    };
    s.ev.on('contacts.upsert', onContacts);
    s.ev.on('contacts.update', onContacts);
    s.ev.on('groups.update', (updates) => {
      names.update(updates);
      for (const g of updates) if (g.id && !g.subject) void refreshGroup(s, g.id);
    });
    s.ev.on('groups.upsert', (gs) => { for (const g of gs) names.set(g.id, g.subject); });
  }

  connect();
  const ownIds = await opened;
  const port = selfPort(() => sock, ownIds, sentIds, { beforeSend: opts.onBeforeSend, cache: sentCache });
  return Object.assign(port, {
    async probe(): Promise<boolean> {
      const s = sock;
      if (!s?.user?.id) return false;
      try {
        // On a dead link Baileys' query swallows its own 60 s timeout and resolves undefined,
        // so only a real (array) answer counts as "WhatsApp answered".
        const r = await s.onWhatsApp(jidNormalizedUser(s.user.id));
        return Array.isArray(r);
      } catch {
        return false;
      }
    },
    reconnect(reason: string): void {
      const s = sock;
      if (closed || !s) return;
      log.warn({ reason }, 'dropping the WhatsApp connection to reconnect');
      void s.end(new Error(reason));
    },
    async close(): Promise<void> {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      sock?.end(undefined);
      sock = null;
      await credsChain;
    },
  });
}
