/**
 * Logger handed to Baileys. Warnings and errors pass through. Of Baileys' debug/info chatter, only
 * the message-retry lines are kept (when the phone cannot decrypt one of our messages it shows
 * "Waiting for this message" and asks us to resend) — and only their ids, never attrs or content.
 */
type Sink = { info(obj: unknown, msg?: string): void; warn(obj: unknown, msg?: string): void; error(obj: unknown, msg?: string): void };

const RETRY_MESSAGES = new Set([
  'recv retry request',
  'recv retry for not fromMe message',
  'will not send message again, as sent too many times',
  'recv retry request, but message not available',
  'error in sending message again',
  // Baileys 7: session handling for our re-sends (participant only)
  'recreating session for outgoing retry',
  'prepared session for retry resend',
]);

function summarize(obj: unknown): Record<string, unknown> {
  const o = (obj ?? {}) as { attrs?: { id?: string }; key?: { id?: string; participant?: string }; ids?: string[]; id?: string; participant?: string };
  const ids = o.ids ?? [o.key?.id || o.attrs?.id || o.id].filter((x): x is string => !!x);
  const participant = o.key?.participant ?? o.participant;
  return participant ? { ids, participant } : { ids };
}

export interface BaileysLogger {
  level: string;
  child(obj: Record<string, unknown>): BaileysLogger;
  trace(obj: unknown, msg?: string): void;
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

export interface RetryLoggerHooks {
  /** A message could not be decrypted (`fromMe` = sent from the owner's own WhatsApp; `messageType` 'skmsg' = group). */
  onDecryptFailure?(f: { fromMe: boolean; id: string; messageType: string }): void;
}

export function retryAwareLogger(base: Sink, hooks: RetryLoggerHooks = {}): BaileysLogger {
  const quiet = (obj: unknown, msg?: string): void => {
    if (msg && RETRY_MESSAGES.has(msg)) base.info(summarize(obj), msg);
  };
  const self: BaileysLogger = {
    level: 'debug',
    child: () => self,
    trace: () => {},
    debug: quiet,
    info: quiet,
    warn: (obj, msg) => base.warn(obj, msg),
    error: (obj, msg) => {
      if (msg && RETRY_MESSAGES.has(msg)) { base.error(summarize(obj), msg); return; }
      if (msg === 'failed to decrypt message') {
        // Common and usually self-healing (WhatsApp retries); log a summary without contact ids.
        const o = (obj ?? {}) as { key?: { id?: string; fromMe?: boolean }; err?: { message?: string }; messageType?: string };
        const fromMe = !!o.key?.fromMe;
        base.warn({ ids: o.key?.id ? [o.key.id] : [], fromMe, error: o.err?.message }, msg);
        try {
          hooks.onDecryptFailure?.({ fromMe, id: o.key?.id ?? '', messageType: o.messageType ?? '' });
        } catch { /* never break Baileys' logging */ }
        return;
      }
      base.error(obj, msg);
    },
  };
  return self;
}
