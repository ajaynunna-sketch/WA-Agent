export interface Config {
  dataDir: string;
  timezone: string;
  llmProxyUrl: string;
  modelLarge: string;
  modelSmall: string;
  embedModel: string;
  backfillDays: number;
  groupBatchMs: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const num = (v: string | undefined, d: number): number => {
    const n = v === undefined || v === '' ? NaN : Number(v);
    return Number.isFinite(n) ? n : d;
  };
  return {
    dataDir: env.DATA_DIR || '/data',
    timezone: env.TZ || 'Asia/Kolkata',
    llmProxyUrl: env.LLM_PROXY_URL || 'http://llm-proxy:8080',
    modelLarge: env.LLM_MODEL_LARGE || 'qwen2.5:7b-instruct-q4_K_M',
    modelSmall: env.LLM_MODEL_SMALL || 'qwen2.5:3b-instruct-q4_K_M',
    embedModel: env.EMBED_MODEL || 'nomic-embed-text',
    backfillDays: num(env.CLASSIFY_BACKFILL_DAYS, 14),
    groupBatchMs: num(env.GROUP_BATCH_MS, 120000),
  };
}
