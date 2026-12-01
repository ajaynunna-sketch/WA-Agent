import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { loadConfig } from '../../src/config.js';
import { createLlmClient, LlmFormatError } from '../../src/llm/client.js';
import { FakeLlm } from '../fakes.js';

const cfg = loadConfig({ LLM_PROXY_URL: 'http://proxy:8080' } as NodeJS.ProcessEnv);
const reply = (content: string) => new Response(JSON.stringify({ message: { content } }), { status: 200 });

function stub(...responses: (() => Response)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    return r();
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('llm client', () => {
  it('uses modelUnderstand for size understand', async () => {
    const c2 = loadConfig({ LLM_PROXY_URL: 'http://proxy:8080', LLM_MODEL_UNDERSTAND: 'und-model' } as NodeJS.ProcessEnv);
    const { f, calls } = stub(() => reply('hi'));
    expect(await createLlmClient(c2, f).text({ system: 's', user: 'u', priority: 'ask', size: 'understand' })).toBe('hi');
    expect(JSON.parse(calls[0].init.body as string).model).toBe('und-model');
  });

  it('aborts a request that takes longer than LLM_TIMEOUT_MS', async () => {
    const slowCfg = loadConfig({ LLM_PROXY_URL: 'http://proxy:8080', LLM_TIMEOUT_MS: '50' } as NodeJS.ProcessEnv);
    let signal: AbortSignal | undefined;
    const f = ((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      signal = init.signal ?? undefined;
      init.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    })) as unknown as typeof fetch;
    const c = createLlmClient(slowCfg, f);
    const t0 = Date.now();
    await expect(c.text({ system: 's', user: 'u', priority: 'ask', size: 'small' })).rejects.toThrow(/timed out|timeout|abort/i);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(signal).toBeDefined();
    await expect(c.embed(['x'], 'ask')).rejects.toThrow();
  });

  it('LLM_TIMEOUT_MS defaults to 10 minutes', () => {
    expect(loadConfig({}).llmTimeoutMs).toBe(600_000);
    expect(loadConfig({ LLM_TIMEOUT_MS: '1234' }).llmTimeoutMs).toBe(1234);
  });

  it('json validates against schema', async () => {
    const { f, calls } = stub(() => reply('{"a":1}'));
    const c = createLlmClient(cfg, f);
    const out = await c.json({ system: 's', user: 'u', schema: z.object({ a: z.number() }), priority: 'ask', size: 'large' });
    expect(out).toEqual({ a: 1 });
    const body = JSON.parse(calls[0].init.body as string);
    expect(calls[0].url).toBe('http://proxy:8080/api/chat');
    expect(body).toMatchObject({ model: cfg.modelLarge, stream: false, format: 'json' });
    expect(body.messages).toEqual([{ role: 'system', content: 's' }, { role: 'user', content: 'u' }]);
  });

  it('retries once on invalid JSON then throws LlmFormatError', async () => {
    const { f, calls } = stub(() => reply('not json'));
    const c = createLlmClient(cfg, f);
    await expect(c.json({ system: 's', user: 'u', schema: z.object({ a: z.number() }), priority: 'ask', size: 'small' }))
      .rejects.toBeInstanceOf(LlmFormatError);
    expect(calls.length).toBe(2);
  });

  it('retries once on schema failure and succeeds', async () => {
    const { f, calls } = stub(() => reply('{"a":"x"}'), () => reply('{"a":2}'));
    const c = createLlmClient(cfg, f);
    expect(await c.json({ system: 's', user: 'u', schema: z.object({ a: z.number() }), priority: 'ask', size: 'small' })).toEqual({ a: 2 });
    expect(calls.length).toBe(2);
  });

  it('sends x-priority header', async () => {
    const { f, calls } = stub(() => reply('hi'));
    const c = createLlmClient(cfg, f);
    expect(await c.text({ system: 's', user: 'u', priority: 'ask', size: 'small' })).toBe('hi');
    expect((calls[0].init.headers as Record<string, string>)['x-priority']).toBe('ask');
    expect(JSON.parse(calls[0].init.body as string).model).toBe(cfg.modelSmall);
  });

  it('embed posts to /api/embed with priority', async () => {
    const { f, calls } = stub(() => new Response(JSON.stringify({ embeddings: [[1, 2]] }), { status: 200 }));
    const c = createLlmClient(cfg, f);
    expect(await c.embed(['x'], 'backfill')).toEqual([[1, 2]]);
    expect(calls[0].url).toBe('http://proxy:8080/api/embed');
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ model: cfg.embedModel, input: ['x'] });
    expect((calls[0].init.headers as Record<string, string>)['x-priority']).toBe('backfill');
  });

  it('HTTP error throws a normal Error without retry', async () => {
    const { f, calls } = stub(() => new Response('boom', { status: 500 }));
    const c = createLlmClient(cfg, f);
    const p = c.text({ system: 's', user: 'u', priority: 'ask', size: 'small' });
    await expect(p).rejects.toThrow(/500/);
    await p.catch((e) => expect(e).not.toBeInstanceOf(LlmFormatError));
    expect(calls.length).toBe(1);
  });
});

describe('FakeLlm', () => {
  it('embeds 768-dim normalised vectors; shared words score closer', async () => {
    const l = new FakeLlm();
    const [a, b, c] = await l.embed(['invoice for the printing order', 'printing order invoice pending', 'happy birthday cake party'], 'ask');
    expect(a.length).toBe(768);
    expect(Math.hypot(...a)).toBeCloseTo(1, 6);
    const dot = (x: number[], y: number[]) => x.reduce((s, v, i) => s + v * y[i], 0);
    expect(dot(a, b)).toBeGreaterThan(dot(a, c) + 0.3);
    expect(await l.embed(['invoice for the printing order'], 'ask')).toEqual([a]);
  });

  it('throws clearly when nothing queued, and supports failNext', async () => {
    const l = new FakeLlm();
    const o = { system: '', user: '', priority: 'ask' as const, size: 'small' as const };
    await expect(l.json({ ...o, schema: z.any() })).rejects.toThrow('FakeLlm: no queued json response');
    await expect(l.text(o)).rejects.toThrow('FakeLlm: no queued text response');
    l.failNext(new Error('down'));
    await expect(l.text(o)).rejects.toThrow('down');
    l.queueJson({ a: 1 }); l.queueText('t');
    expect(await l.json({ ...o, schema: z.object({ a: z.number() }) })).toEqual({ a: 1 });
    expect(await l.text(o)).toBe('t');
    expect(l.calls.length).toBe(5);
  });
});
