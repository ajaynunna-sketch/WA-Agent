// `npm run eval:intents` — see src/eval-intents.ts (built to dist/eval-intents.js for the container).
import { main } from '../src/eval-intents.js';

await main();
process.exitCode = 0;
