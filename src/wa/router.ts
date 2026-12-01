import type { Db } from '../db/schema.js';
import type { NormalizedMessage, WaPort } from '../types.js';
import type { Profile } from '../profile/profile.js';
import { claimSelfChatMessage, isSentByAgent, recordSentByAgent } from '../db/repo.js';

export const SORRY_REPLY = 'Sorry, something went wrong handling that. Please try again.';
export const MODEL_DOWN_REPLY = "My AI model isn't reachable right now. Check that Ollama is running on the Mac, then try again in a minute.";

/** Picks the reply for a failed message: a clear one when the local AI model can't be reached. */
export function describeFailure(err: unknown): string {
  const e = err as { name?: string; message?: string; cause?: { code?: string } } | undefined;
  const msg = e?.message ?? '';
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return MODEL_DOWN_REPLY;
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|failed: HTTP 5\d\d/i.test(msg)) return MODEL_DOWN_REPLY;
  if (e?.cause?.code && /ECONN|ENOTFOUND|EAI_AGAIN/.test(e.cause.code)) return MODEL_DOWN_REPLY;
  return SORRY_REPLY;
}

export interface RouterLog {
  info(obj: object, msg?: string): void;
  debug(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface OnboardingFlow { start(): Promise<void>; onAnswer(text: string): Promise<'continue' | 'done'> }

/**
 * Which onboarding runs: the persona flow for a fresh profile or one already in it; an old
 * question-by-question interview already under way finishes the old way. null once onboarding is done.
 */
export function onboardingFlow(p: Profile): 'persona' | 'interview' | null {
  if (p.onboarding !== 'pending') return null;
  return p.onboardingStep === 0 || p.personaStage !== 'none' ? 'persona' : 'interview';
}

export interface RouterDeps {
  db: Db;
  wa: Pick<WaPort, 'sendToSelf'>;
  /** The old 9-question interview (profiles part-way through it). */
  interview: OnboardingFlow;
  /** Persona-based setup; without it every pending onboarding uses `interview`. */
  persona?: OnboardingFlow;
  /** Handles one owner message (onboarding done) and returns the reply; '' means nothing to send. */
  converse: (m: NormalizedMessage) => Promise<string>;
  getProfile: () => Profile;
  log?: RouterLog;
}

export interface Router {
  /** Run the onboarding's first message if onboarding is pending (once). */
  start(): Promise<void>;
  onSelfChatMessage(m: NormalizedMessage): Promise<void>;
  /** Send to the owner's self-chat and remember the id so the echo is ignored. */
  send(text: string): Promise<string>;
  /** Run `fn` on the same serial queue as message handling (e.g. a profile reload). */
  runExclusive(fn: () => void | Promise<void>): Promise<void>;
  /** Resolves when everything queued so far has been handled. */
  idle(): Promise<void>;
}

const noop = (): void => undefined;
const SILENT: RouterLog = { info: noop, debug: noop, error: noop };

export function createRouter(deps: RouterDeps): Router {
  const { db, wa } = deps;
  const log = deps.log ?? SILENT;
  let started = false;
  // Serialises all self-chat handling so profile writes never race.
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (fn: () => Promise<void>): Promise<void> => {
    const p = chain.then(fn, fn);
    chain = p.catch(() => undefined);
    return p;
  };

  async function send(text: string): Promise<string> {
    const id = await wa.sendToSelf(text);
    recordSentByAgent(db, id);
    return id;
  }

  const flowFor = (p: Profile): OnboardingFlow =>
    (onboardingFlow(p) === 'persona' && deps.persona ? deps.persona : deps.interview);

  async function startOnce(): Promise<void> {
    if (started) return;
    started = true;
    const p = deps.getProfile();
    if (p.onboarding === 'pending') await flowFor(p).start();
  }

  async function handle(m: NormalizedMessage): Promise<void> {
    // Checked inside the chain so an echo of a reply sent by an earlier queued message is recognised.
    if (isSentByAgent(db, m.id)) { log.debug({ id: m.id }, 'ignoring own echo'); return; }
    if (m.isHistory) return;
    // Recorded before any work so a duplicate delivery (e.g. live + offline replay) never runs twice.
    if (!claimSelfChatMessage(db, m.id)) { log.debug({ id: m.id }, 'ignoring duplicate self-chat message'); return; }
    const text = (m.text ?? m.mediaCaption ?? '').trim();
    if (!text) return;
    log.info({ id: m.id }, 'self-chat message');
    log.debug({ id: m.id, text }, 'self-chat text');
    try {
      if (deps.getProfile().onboarding === 'pending') {
        await startOnce(); // the first question always goes out before any answer is handled
        const p = deps.getProfile();
        log.info({ id: m.id, flow: onboardingFlow(p), step: p.onboardingStep, stage: p.personaStage }, 'onboarding answer received');
        const result = await flowFor(p).onAnswer(text);
        const q = deps.getProfile();
        log.info({ id: m.id, step: q.onboardingStep, stage: q.personaStage, result }, 'onboarding answer handled');
        return;
      }
      const reply = await deps.converse(m);
      if (reply) await send(reply);
    } catch (err) {
      log.error({ id: m.id, err }, 'self-chat handling failed');
      try { await send(describeFailure(err)); } catch (e) { log.error({ err: e }, 'could not send apology'); }
    }
  }

  return {
    start: () => enqueue(async () => {
      try {
        await startOnce();
      } catch (err) {
        log.error({ err }, 'onboarding start failed');
      }
    }),
    onSelfChatMessage: (m) => enqueue(() => handle(m)),
    send,
    runExclusive: (fn) => enqueue(async () => { await fn(); }),
    idle: () => chain,
  };
}
