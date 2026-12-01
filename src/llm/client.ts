import type { ZodType } from 'zod';
import type { Config } from '../config.js';
import type { LlmClient, LlmSize, Priority } from '../types.js';

export class LlmFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmFormatError';
  }
}

export function createLlmClient(cfg: Config, fetchImpl: typeof fetch = fetch): LlmClient {
  const base = cfg.llmProxyUrl.replace(/\/+$/, '');

  async function post(path: string, body: unknown, priority: Priority): Promise<unknown> {
    const res = await fetchImpl(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-priority': priority },
      body: JSON.stringify(body),
      // Never wait forever on a hung proxy/Ollama; queue time in the proxy counts too.
      signal: AbortSignal.timeout(cfg.llmTimeoutMs),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      throw new Error(`LLM request to ${path} failed: HTTP ${res.status} ${detail}`);
    }
    return res.json();
  }

  async function chat(o: { system: string; user: string; priority: Priority; size: LlmSize }, json: boolean): Promise<string> {
    const data = (await post('/api/chat', {
      model: o.size === 'large' ? cfg.modelLarge : o.size === 'understand' ? cfg.modelUnderstand : cfg.modelSmall,
      stream: false,
      ...(json ? { format: 'json' } : {}),
      messages: [
        { role: 'system', content: o.system },
        { role: 'user', content: o.user },
      ],
    }, o.priority)) as { message?: { content?: unknown } };
    const content = data?.message?.content;
    if (typeof content !== 'string') throw new Error('LLM response missing message.content');
    return content;
  }

  return {
    async json<T>(o: { system: string; user: string; schema: ZodType<T>; priority: Priority; size: LlmSize }): Promise<T> {
      let lastErr = '';
      for (let attempt = 0; attempt < 2; attempt++) {
        const content = await chat(o, true);
        let parsed: unknown;
        try {
          parsed = JSON.parse(content);
        } catch {
          lastErr = 'invalid JSON';
          continue;
        }
        const r = o.schema.safeParse(parsed);
        if (r.success) return r.data;
        lastErr = `schema validation failed: ${r.error.message}`;
      }
      throw new LlmFormatError(`LLM returned unusable output twice (${lastErr})`);
    },
    text: (o) => chat(o, false),
    async embed(texts, priority) {
      const data = (await post('/api/embed', { model: cfg.embedModel, input: texts }, priority)) as { embeddings?: number[][] };
      if (!Array.isArray(data?.embeddings)) throw new Error('LLM embed response missing embeddings');
      return data.embeddings;
    },
  };
}
