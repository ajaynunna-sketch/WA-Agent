import { startProxy } from './server.js';

const port = Number(process.env.PORT || 8080);
const ollamaUrl = process.env.OLLAMA_URL || 'http://ollama:11434';
const proxy = await startProxy({ port, ollamaUrl });
console.log(`llm-proxy listening on :${proxy.port} -> ${ollamaUrl}`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { void proxy.close().then(() => process.exit(0)); });
