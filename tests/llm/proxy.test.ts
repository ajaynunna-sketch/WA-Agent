import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { proxyOptionsFromEnv, startProxy } from '../../llm-proxy/src/server.js';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

function listen(handler: http.RequestListener): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as AddressInfo).port;
      const close = () => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); });
      closers.push(close);
      resolve({ port, close });
    });
  });
}

const post = (port: number, path: string, body: string, priority?: string) =>
  fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body, headers: priority ? { 'x-priority': priority } : {} });

async function until(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!cond()) throw new Error('timeout');
}

describe('llm proxy', () => {
  it('serves higher priority first', async () => {
    const received: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const ollama = await listen(async (req, res) => {
      let b = ''; for await (const c of req) b += c;
      received.push(b);
      if (b === 'first') await gate;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ echo: b }));
    });
    const proxy = await startProxy({ port: 0, ollamaUrl: `http://127.0.0.1:${ollama.port}`, concurrency: 1 });
    closers.push(proxy.close);
    const port = proxy.port;

    const p1 = post(port, '/api/chat', 'first', 'backfill');
    await until(() => received.length === 1);
    const rest = [
      post(port, '/api/chat', 'backfill', 'backfill'),
      post(port, '/api/chat', 'classify', 'classify'),
      post(port, '/api/chat', 'ask', 'ask'),
    ];
    await new Promise((r) => setTimeout(r, 100)); // let all three enqueue
    release();
    const all = await Promise.all([p1, ...rest]);
    expect(received).toEqual(['first', 'ask', 'classify', 'backfill']);
    expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(await all[3].json()).toEqual({ echo: 'ask' });
  });

  it('FIFO within a rank; missing/unknown priority is lowest', async () => {
    const received: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const ollama = await listen(async (req, res) => {
      let b = ''; for await (const c of req) b += c;
      received.push(b);
      if (b === 'first') await gate;
      res.end('ok');
    });
    const proxy = await startProxy({ port: 0, ollamaUrl: `http://127.0.0.1:${ollama.port}` });
    closers.push(proxy.close);
    const p1 = post(proxy.port, '/api/chat', 'first', 'ask');
    await until(() => received.length === 1);
    const ps = [
      post(proxy.port, '/api/chat', 'none'),
      post(proxy.port, '/api/chat', 'junk', 'bogus'),
      post(proxy.port, '/api/chat', 'd1', 'digest'),
      post(proxy.port, '/api/chat', 'd2', 'digest'),
    ];
    await new Promise((r) => setTimeout(r, 100));
    release();
    await Promise.all([p1, ...ps]);
    expect(received).toEqual(['first', 'd1', 'd2', 'none', 'junk']);
  });

  it('passes through upstream status and body unchanged', async () => {
    const ollama = await listen((_req, res) => { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"model not found"}'); });
    const proxy = await startProxy({ port: 0, ollamaUrl: `http://127.0.0.1:${ollama.port}` });
    closers.push(proxy.close);
    const r = await post(proxy.port, '/api/chat', '{}', 'ask');
    expect(r.status).toBe(404);
    expect(await r.text()).toBe('{"error":"model not found"}');
  });

  it('returns 502 JSON when Ollama is unreachable', async () => {
    const dead = await listen(() => {});
    const deadPort = dead.port;
    await dead.close();
    const proxy = await startProxy({ port: 0, ollamaUrl: `http://127.0.0.1:${deadPort}` });
    closers.push(proxy.close);
    const r = await post(proxy.port, '/api/embed', '{}', 'ask');
    expect(r.status).toBe(502);
    expect(await r.json()).toHaveProperty('error');
    // still alive
    expect((await post(proxy.port, '/api/embed', '{}', 'ask')).status).toBe(502);
  });

  it('rejects non-/api paths with 404', async () => {
    const proxy = await startProxy({ port: 0, ollamaUrl: 'http://127.0.0.1:1' });
    closers.push(proxy.close);
    expect((await post(proxy.port, '/other', '{}')).status).toBe(404);
  });

  it('only forwards /api/chat and /api/embed; other /api paths get 404 without reaching Ollama', async () => {
    const paths: string[] = [];
    const ollama = await listen((req, res) => { paths.push(req.url!); res.end('{}'); });
    const proxy = await startProxy({ port: 0, ollamaUrl: `http://127.0.0.1:${ollama.port}` });
    closers.push(proxy.close);
    for (const p of ['/api/pull', '/api/delete', '/api/generate', '/api/tags', '/api/chat/x', '/api/chatty']) {
      expect((await post(proxy.port, p, '{}', 'ask')).status).toBe(404);
    }
    expect((await post(proxy.port, '/api/chat', '{}', 'ask')).status).toBe(200);
    expect((await post(proxy.port, '/api/embed', '{}', 'ask')).status).toBe(200);
    expect((await post(proxy.port, '/api/chat?x=1', '{}', 'ask')).status).toBe(200);
    expect(paths).toEqual(['/api/chat', '/api/embed', '/api/chat?x=1']);
  });

  it('times out a slow upstream with 504 JSON and frees the slot', async () => {
    const received: string[] = [];
    const ollama = await listen(async (req, res) => {
      let b = ''; for await (const c of req) b += c;
      received.push(b);
      if (b === 'slow') return; // never answers
      res.end(JSON.stringify({ echo: b }));
    });
    const proxy = await startProxy({ port: 0, ollamaUrl: `http://127.0.0.1:${ollama.port}`, concurrency: 1, upstreamTimeoutMs: 150 });
    closers.push(proxy.close);
    const slow = post(proxy.port, '/api/chat', 'slow', 'ask');
    await until(() => received.length === 1);
    const next = post(proxy.port, '/api/chat', 'next', 'ask');
    const r = await slow;
    expect(r.status).toBe(504);
    expect(await r.json()).toHaveProperty('error');
    const n = await next;
    expect(n.status).toBe(200);
    expect(await n.json()).toEqual({ echo: 'next' });
  });

  it('rejects request bodies over the cap with 413 without forwarding', async () => {
    const received: string[] = [];
    const ollama = await listen(async (req, res) => {
      let b = ''; for await (const c of req) b += c;
      received.push(b);
      res.end('{}');
    });
    const proxy = await startProxy({ port: 0, ollamaUrl: `http://127.0.0.1:${ollama.port}`, maxBodyBytes: 1000 });
    closers.push(proxy.close);
    const r = await post(proxy.port, '/api/chat', 'x'.repeat(5000), 'ask');
    expect(r.status).toBe(413);
    expect(await r.json()).toHaveProperty('error');
    expect((await post(proxy.port, '/api/chat', 'x'.repeat(1000), 'ask')).status).toBe(200);
    expect(received).toEqual(['x'.repeat(1000)]);
  });

  it('rejects an over-cap chunked body (no content-length) with 413', async () => {
    let reached = false;
    const ollama = await listen((_req, res) => { reached = true; res.end('{}'); });
    const proxy = await startProxy({ port: 0, ollamaUrl: `http://127.0.0.1:${ollama.port}`, maxBodyBytes: 1000 });
    closers.push(proxy.close);
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'POST', path: '/api/chat' }, (res) => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject);
      for (let i = 0; i < 10; i++) req.write('y'.repeat(500));
      req.end();
    });
    expect(status).toBe(413);
    expect(reached).toBe(false);
  });

  it('defaults: 5 minute upstream timeout and 10 MB body cap, overridable from env', () => {
    expect(proxyOptionsFromEnv({})).toEqual({ port: 8080, ollamaUrl: 'http://ollama:11434', upstreamTimeoutMs: 300_000, maxBodyBytes: 10 * 1024 * 1024 });
    expect(proxyOptionsFromEnv({ UPSTREAM_TIMEOUT_MS: '1000', PORT: '9' })).toMatchObject({ port: 9, upstreamTimeoutMs: 1000 });
  });
});
