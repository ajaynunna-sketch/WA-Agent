import type { LlmClient, NormalizedMessage, Priority, WaPort } from '../src/types.js';
import type { ZodType } from 'zod';

export interface FakeLlmCall { kind: 'json' | 'text' | 'embed'; system: string; user: string; priority: Priority }

export const EMBED_DIMS = 768;

function hashWord(w: string): number {
  let h = 2166136261;
  for (let i = 0; i < w.length; i++) { h ^= w.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

export function fakeEmbedding(text: string): number[] {
  const v = new Array<number>(EMBED_DIMS).fill(0);
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const w of words) {
    const h = hashWord(w);
    v[h % EMBED_DIMS] += 1;
    v[(Math.imul(h, 2654435761) >>> 0) % EMBED_DIMS] += 0.5;
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  if (norm === 0) { v[0] = 1; return v; }
  return v.map((x) => x / norm);
}

export class FakeLlm implements LlmClient {
  calls: FakeLlmCall[] = [];
  private jsonQ: unknown[] = [];
  private textQ: string[] = [];
  private failures: Error[] = [];

  queueJson(value: unknown): void { this.jsonQ.push(value); }
  queueText(value: string): void { this.textQ.push(value); }
  failNext(err: Error): void { this.failures.push(err); }

  private maybeFail(): void {
    const e = this.failures.shift();
    if (e) throw e;
  }

  async json<T>(o: { system: string; user: string; schema: ZodType<T>; priority: Priority; size: 'small' | 'large' }): Promise<T> {
    this.calls.push({ kind: 'json', system: o.system, user: o.user, priority: o.priority });
    this.maybeFail();
    if (this.jsonQ.length === 0) throw new Error('FakeLlm: no queued json response');
    return o.schema.parse(this.jsonQ.shift());
  }

  async text(o: { system: string; user: string; priority: Priority; size: 'small' | 'large' }): Promise<string> {
    this.calls.push({ kind: 'text', system: o.system, user: o.user, priority: o.priority });
    this.maybeFail();
    const t = this.textQ.shift();
    if (t === undefined) throw new Error('FakeLlm: no queued text response');
    return t;
  }

  async embed(texts: string[], priority: Priority): Promise<number[][]> {
    this.calls.push({ kind: 'embed', system: '', user: texts.join('\n'), priority });
    this.maybeFail();
    return texts.map(fakeEmbedding);
  }
}

export class FakeWa implements WaPort {
  ownJid = '910000000000@s.whatsapp.net';
  sent: string[] = [];
  groups: { id: string; name: string }[] = [];
  async sendToSelf(text: string): Promise<string> {
    this.sent.push(text);
    return `sent-${this.sent.length}`;
  }
  async listGroups(): Promise<{ id: string; name: string }[]> { return this.groups; }
}

let seq = 0;
export function makeMsg(partial: Partial<NormalizedMessage> = {}): NormalizedMessage {
  seq += 1;
  return {
    id: `m${seq}`, chatId: '911111111111@s.whatsapp.net', chatType: 'individual', chatName: null,
    senderJid: '911111111111@s.whatsapp.net', senderName: null, fromMe: false, ts: 1_700_000_000_000 + seq,
    text: 'hello', mediaType: null, mediaCaption: null, quotedId: null, mentionsOwner: false, isHistory: false,
    ...partial,
  };
}
