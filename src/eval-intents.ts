// Checks how well the assistant understands the owner's own wording, with the real embedding model.
// Runs the held-out phrasings in tests/fixtures/intent-phrases.json through the exact shortcuts and the
// meaning-based matcher (in an in-memory database: the person's data is never opened) and prints a report.
//   npx tsx scripts/eval-intents.ts [--json [file]] [--phrases file]     (from the repo)
//   node dist/eval-intents.js [--json [file]] [--phrases file]           (inside the agent container)
// Always exits 0: it is a report, not a test.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { createLlmClient } from './llm/client.js';
import { openDb } from './db/schema.js';
import { createIntentMatcher } from './conversation/intents.js';
import { EvalPhrases, evaluatePhrases, formatReport, summarise } from './conversation/intent-eval.js';

/** Same relative path from src/ (tsx) and dist/ (built). */
const DEFAULT_PHRASES = new URL('../tests/fixtures/intent-phrases.json', import.meta.url);
const DEFAULT_JSON = 'intent-eval-results.json';

interface Args { json: string | null; phrases: string | URL }

export function parseArgs(argv: readonly string[]): Args {
  const args: Args = { json: null, phrases: DEFAULT_PHRASES };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--json') {
      const next = argv[i + 1];
      args.json = next && !next.startsWith('--') ? (i++, next) : DEFAULT_JSON;
    } else if (a.startsWith('--json=')) args.json = a.slice(7) || DEFAULT_JSON;
    else if (a === '--phrases' && argv[i + 1]) args.phrases = argv[++i]!;
    else if (a.startsWith('--phrases=')) args.phrases = a.slice(10);
  }
  return args;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv);
  let cfg;
  try {
    cfg = loadConfig(process.env);
  } catch (e) {
    console.log(`Settings problem: ${errText(e)}`);
    return;
  }
  let phrases;
  try {
    phrases = EvalPhrases.parse(JSON.parse(readFileSync(args.phrases, 'utf8')));
  } catch (e) {
    console.log(`Could not read the test phrases: ${errText(e)}`);
    return;
  }

  const llm = createLlmClient(cfg);
  console.log(`Checking ${phrases.length} phrasings with the embedding model "${cfg.embedModel}" …`);
  try {
    const [v] = await llm.embed(['hello'], 'ask');
    if (!v?.length) throw new Error('the model returned no vector');
  } catch (e) {
    console.log(`Could not reach the embedding model "${cfg.embedModel}": ${errText(e)}`);
    console.log('Is Ollama running, and has the model been downloaded (ollama pull <model>)?');
    return;
  }

  const matcher = createIntentMatcher({ db: openDb(':memory:'), llm, embedModel: cfg.embedModel });
  const shortcutCtx = { now: Date.now(), timezone: cfg.timezone, clarificationPending: false };
  const results = await evaluatePhrases(phrases, {
    matcher, shortcutCtx,
    onProgress: (done, total) => { if (done % 50 === 0 || done === total) console.log(`  ${done}/${total}`); },
  });
  const report = summarise(results);
  console.log('');
  console.log(formatReport(report, { embedModel: cfg.embedModel }));

  if (args.json) {
    try {
      writeFileSync(args.json, JSON.stringify({ embedModel: cfg.embedModel, at: new Date().toISOString(), ...report }, null, 2));
      console.log(`\nFull results written to ${args.json}`);
    } catch (e) {
      console.log(`\nCould not write ${args.json}: ${errText(e)}`);
    }
  }
}

function isEntry(): boolean {
  try {
    return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isEntry()) {
  main().catch((e) => console.log(`The check stopped early: ${errText(e)}`)).finally(() => { process.exitCode = 0; });
}
