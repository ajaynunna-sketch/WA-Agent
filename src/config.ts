export interface Config {
  dataDir: string;
  timezone: string;
  llmProxyUrl: string;
  modelLarge: string;
  modelSmall: string;
  /** Model for the understand step and persona expansion (default: modelSmall). */
  modelUnderstand: string;
  embedModel: string;
  backfillDays: number;
  groupBatchMs: number;
  /** Each LLM HTTP request (including time queued in the proxy) is aborted after this long. */
  llmTimeoutMs: number;
  /** Daily "all good" message time (HH:mm, owner's timezone) or 'off'. */
  heartbeatTime: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const num = (name: string, d: number): number => {
    const v = env[name];
    if (v === undefined || v === '') return d;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number, got "${v}"`);
    return n;
  };
  const modelSmall = env.LLM_MODEL_SMALL || 'qwen2.5:3b-instruct-q4_K_M';
  return {
    dataDir: env.DATA_DIR || '/data',
    timezone: env.TZ || 'Asia/Kolkata',
    llmProxyUrl: env.LLM_PROXY_URL || 'http://llm-proxy:8080',
    modelLarge: env.LLM_MODEL_LARGE || 'qwen2.5:7b-instruct-q4_K_M',
    modelSmall,
    modelUnderstand: env.LLM_MODEL_UNDERSTAND || modelSmall,
    embedModel: env.EMBED_MODEL || 'nomic-embed-text',
    backfillDays: num('CLASSIFY_BACKFILL_DAYS', 14),
    groupBatchMs: num('GROUP_BATCH_MS', 120000),
    llmTimeoutMs: num('LLM_TIMEOUT_MS', 600_000),
    heartbeatTime: heartbeat(env.HEARTBEAT_TIME),
  };
}

function heartbeat(v: string | undefined): string {
  const t = (v ?? '').trim().toLowerCase();
  if (!t) return '08:00';
  if (t === 'off') return 'off';
  const m = /^(\d{1,2}):(\d{2})$/.exec(t);
  if (m && Number(m[1]) < 24 && Number(m[2]) < 60) return `${m[1]!.padStart(2, '0')}:${m[2]}`;
  throw new Error(`HEARTBEAT_TIME must be HH:mm or "off", got "${v}"`);
}
