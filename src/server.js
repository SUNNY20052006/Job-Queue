import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { openJobStore } from './job-store.js';
import { DEFAULT_RETRY_DELAY_MS, startWorker } from './worker.js';

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer from 1 to 65535.');
}

const retryDelayMs = Number(process.env.RETRY_DELAY_MS ?? DEFAULT_RETRY_DELAY_MS);
if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs < 1) {
  throw new Error('RETRY_DELAY_MS must be a positive integer in milliseconds.');
}

const filename = process.env.JOB_DB_PATH
  ? resolve(process.env.JOB_DB_PATH)
  : fileURLToPath(new URL('../data/jobs.sqlite', import.meta.url));
mkdirSync(dirname(filename), { recursive: true });
const store = openJobStore(filename);
const app = createApp(store);
const server = app.listen(port, '127.0.0.1');

server.once('error', (error) => {
  console.error('Could not start the API:', error.message);
  store.close();
  process.exitCode = 1;
});

server.once('listening', () => {
  const stopWorker = startWorker(store, { retryDelayMs });
  console.log(`Job API listening at http://127.0.0.1:${port}`);
  console.log(`Retry delay is ${retryDelayMs} ms`);

  let stopping = false;
  function shutdown() {
    if (stopping) return;
    stopping = true;
    const workerStopped = stopWorker();
    server.close(async () => {
      await workerStopped;
      store.close();
    });
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
});
