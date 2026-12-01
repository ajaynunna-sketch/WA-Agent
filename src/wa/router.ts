import type { Db } from '../db/schema.js';
import type { NormalizedMessage, WaPort } from '../types.js';
import type { Profile } from '../profile/profile.js';
import type { Command } from '../commands/commands.js';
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

export interface RouterDeps {
  db: Db;
  wa: Pick<WaPort, 'sendToSelf'>;
  interview: { start(): Promise<void>; onAnswer(text: string): Promise<'continue' | 'done'> };
  parseCommand: (text: string, lastAgentMessage: string | null) => Promise<Command>;
  executeCommand: (cmd: Command) => Promise<string>;
  answerQuestion: (question: string) => Promise<string>;
  getProfile: () => Profile;
  /** Text of the most recent message the agent sent from anywhere; defaults to the router's own sends. */
  lastAgentMessage?: () => string | null;
  log?: RouterLog;
}

export interface Router {
  /** Run the onboarding interview's first question if onboarding is pending (once). */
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
  let lastSent: string | null = null;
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
    lastSent = text;
    return id;
  }

  async function startOnce(): Promise<void> {
    if (started) return;
    started = true;
    if (deps.getProfile().onboarding === 'pending') await deps.interview.start();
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
        log.info({ id: m.id, step: deps.getProfile().onboardingStep }, 'onboarding answer received');
        const result = await deps.interview.onAnswer(text);
        log.info({ id: m.id, step: deps.getProfile().onboardingStep, result }, 'onboarding answer handled');
        return;
      }
      const last = deps.lastAgentMessage ? deps.lastAgentMessage() : lastSent;
      const cmd = await deps.parseCommand(text, last);
      if (cmd.type !== 'not_a_command') {
        log.info({ id: m.id, command: cmd.type }, 'command');
        const reply = await deps.executeCommand(cmd);
        if (reply) await send(reply);
        return;
      }
      await send(await deps.answerQuestion(text));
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
