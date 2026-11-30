import { proxyOptionsFromEnv, startProxy } from './server.js';

const opts = proxyOptionsFromEnv(process.env);
const proxy = await startProxy(opts);
console.log(`llm-proxy listening on :${proxy.port} -> ${opts.ollamaUrl}`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { void proxy.close().then(() => process.exit(0)); });
