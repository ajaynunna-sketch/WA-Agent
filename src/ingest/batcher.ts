import type { NormalizedMessage } from '../types.js';

export interface BatcherClock {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (h: any) => void;
}

const defaultClock: BatcherClock = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h),
};

/** Collects messages per chat; the timer starts at the first message of a burst and one flush covers the window. */
export class GroupBatcher {
  private buckets = new Map<string, { msgs: NormalizedMessage[]; timer: unknown }>();

  constructor(
    private windowMs: number,
    private flush: (chatId: string, msgs: NormalizedMessage[]) => Promise<void>,
    private clock: BatcherClock = defaultClock,
    private log: (msg: string, err: unknown) => void = (m, e) => console.error(m, e),
  ) {}

  add(m: NormalizedMessage): void {
    const b = this.buckets.get(m.chatId);
    if (b) { b.msgs.push(m); return; }
    const timer = this.clock.setTimeout(() => { void this.run(m.chatId); }, this.windowMs);
    this.buckets.set(m.chatId, { msgs: [m], timer });
  }

  /** True while the message is held in a not-yet-flushed batch. */
  has(id: string): boolean {
    for (const b of this.buckets.values()) if (b.msgs.some((m) => m.id === id)) return true;
    return false;
  }

  private async run(chatId: string): Promise<void> {
    const b = this.buckets.get(chatId);
    if (!b) return;
    this.buckets.delete(chatId);
    this.clock.clearTimeout(b.timer);
    try {
      await this.flush(chatId, b.msgs);
    } catch (err) {
      this.log(`GroupBatcher flush failed for ${chatId}`, err);
    }
  }

  async flushAll(): Promise<void> {
    await Promise.all([...this.buckets.keys()].map((id) => this.run(id)));
  }
}
