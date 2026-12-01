import { pino } from 'pino';
import { loadConfig } from './config.js';
import { startApp } from './app.js';
import { quietSignalConsole } from './util/quiet-console.js';

// Keep WhatsApp encryption session dumps (they contain key material) out of the logs.
quietSignalConsole();

// A logged-out session exits with code 2 from the WhatsApp adapter ("LOGGED OUT — re-link required").
const logger = pino({ level: process.env.LOG_LEVEL || 'info' });

process.on('unhandledRejection', (err) => {
  logger.fatal({ err }, 'unhandled rejection');
  process.exit(1);
});

try {
  await startApp(loadConfig());
} catch (err) {
  logger.fatal({ err }, 'fatal error during startup');
  process.exit(1);
}
