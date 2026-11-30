import http from 'node:http';
import type { AddressInfo } from 'node:net';

const RANK: Record<string, number> = { ask: 0, digest: 1, classify: 2, backfill: 3 };
const LOWEST = 3;

/** The only Ollama endpoints agents may use (no pull / delete / create / generate …). */
const ALLOWED_PATHS = new Set(['/api/chat', '/api/embed']);
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

export interface ProxyOptions {
  port: number;
  ollamaUrl: string;
  concurrency?: number;
  /** A forwarded request that takes longer than this gets 504 and frees its slot. */
  upstreamTimeoutMs?: number;
  /** Request bodies larger than this get 413. */
  maxBodyBytes?: number;
}

export function proxyOptionsFromEnv(env: NodeJS.ProcessEnv): ProxyOptions {
  const num = (name: string, d: number): number => {
    const v = env[name];
    if (v === undefined || v === '') return d;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number, got "${v}"`);
    return n;
  };
  return {
    port: num('PORT', 8080),
    ollamaUrl: env.OLLAMA_URL || 'http://ollama:11434',
    upstreamTimeoutMs: num('UPSTREAM_TIMEOUT_MS', DEFAULT_UPSTREAM_TIMEOUT_MS),
    maxBodyBytes: num('MAX_BODY_BYTES', DEFAULT_MAX_BODY_BYTES),
  };
}
export interface ProxyHandle { port: number; close(): Promise<void> }

interface Job { rank: number; seq: number; run: () => Promise<void> }

const sendJson = (res: http.ServerResponse, status: number, body: unknown, extra: http.OutgoingHttpHeaders = {}): void => {
  res.writeHead(status, { 'content-type': 'application/json', ...extra });
  res.end(JSON.stringify(body));
};

export function startProxy({
  port, ollamaUrl, concurrency = 1,
  upstreamTimeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS, maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
}: ProxyOptions): Promise<ProxyHandle> {
  const upstream = new URL(ollamaUrl);
  const queue: Job[] = [];
  let active = 0;
  let seq = 0;

  const pump = (): void => {
    while (active < concurrency && queue.length > 0) {
      let best = 0;
      for (let i = 1; i < queue.length; i++) {
        const a = queue[i], b = queue[best];
        if (a.rank < b.rank || (a.rank === b.rank && a.seq < b.seq)) best = i;
      }
      const [job] = queue.splice(best, 1);
      active++;
      job.run().catch(() => {}).finally(() => { active--; pump(); });
    }
  };

  const forward = (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer): Promise<void> =>
    new Promise((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const headers = { ...req.headers, host: upstream.host, 'content-length': String(body.length) };
      delete headers['transfer-encoding'];
      const out = http.request({
        protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port,
        method: req.method, path: req.url, headers,
      }, (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
        up.on('end', done);
        up.on('error', () => { res.destroy(); done(); });
        res.on('close', () => { up.destroy(); done(); });
      });
      // A hung upstream must not hold the only slot forever.
      const timer = setTimeout(() => {
        if (settled) return;
        if (!res.headersSent) sendJson(res, 504, { error: `upstream timed out after ${upstreamTimeoutMs} ms` });
        else res.destroy();
        out.destroy();
        done();
      }, upstreamTimeoutMs);
      out.on('error', (err) => {
        if (settled) return;
        if (!res.headersSent) sendJson(res, 502, { error: `upstream unreachable: ${err.message}` });
        else res.destroy();
        done();
      });
      // abandon upstream work if the client went away while the request was in flight
      res.on('close', () => { if (!res.writableEnded) { out.destroy(); done(); } });
      out.end(body);
    });

  const server = http.createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]!;
    if (!ALLOWED_PATHS.has(path)) {
      sendJson(res, 404, { error: 'not found' });
      req.resume();
      return;
    }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      sendJson(res, 413, { error: `request body over ${maxBodyBytes} bytes` }, { connection: 'close' });
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (c: Buffer) => {
      if (tooBig) return;
      size += c.length;
      if (size > maxBodyBytes) { tooBig = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on('error', () => res.destroy());
    req.on('end', () => {
      if (tooBig) {
        sendJson(res, 413, { error: `request body over ${maxBodyBytes} bytes` }, { connection: 'close' });
        return;
      }
      const raw = req.headers['x-priority'];
      const rank = RANK[(Array.isArray(raw) ? raw[0] : raw ?? '').toLowerCase()] ?? LOWEST;
      const body = Buffer.concat(chunks);
      let gone = false;
      res.on('close', () => { if (!res.writableEnded) gone = true; });
      queue.push({
        rank, seq: seq++,
        run: () => (gone ? Promise.resolve() : forward(req, res, body)),
      });
      pump();
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
      });
    });
  });
}
