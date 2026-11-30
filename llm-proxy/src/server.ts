import http from 'node:http';
import type { AddressInfo } from 'node:net';

const RANK: Record<string, number> = { ask: 0, digest: 1, classify: 2, backfill: 3 };
const LOWEST = 3;

export interface ProxyOptions { port: number; ollamaUrl: string; concurrency?: number }
export interface ProxyHandle { port: number; close(): Promise<void> }

interface Job { rank: number; seq: number; run: () => Promise<void> }

export function startProxy({ port, ollamaUrl, concurrency = 1 }: ProxyOptions): Promise<ProxyHandle> {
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
      const headers = { ...req.headers, host: upstream.host, 'content-length': String(body.length) };
      delete headers['transfer-encoding'];
      const out = http.request({
        protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port,
        method: req.method, path: req.url, headers,
      }, (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
        up.on('end', resolve);
        up.on('error', () => { res.destroy(); resolve(); });
        res.on('close', () => { up.destroy(); resolve(); });
      });
      out.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: `upstream unreachable: ${err.message}` }));
        } else res.destroy();
        resolve();
      });
      // abandon upstream work if the client went away while the request was in flight
      res.on('close', () => { if (!res.writableEnded) out.destroy(); });
      out.end(body);
    });

  const server = http.createServer((req, res) => {
    if (!req.url || !req.url.startsWith('/api/')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('error', () => res.destroy());
    req.on('end', () => {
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
