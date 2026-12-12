import { runJobAttempt } from './job-attempt.js';
import { DEFAULT_RETRY_DELAY_MS } from './job-record.js';

export { DEFAULT_RETRY_DELAY_MS } from './job-record.js';

export function startWorker(store, { retryDelayMs = DEFAULT_RETRY_DELAY_MS, pollIntervalMs = 100 } = {}) {
  store.recoverInterruptedJobs(retryDelayMs);

  async function processNextJob() {
    const job = store.claimNext();
    if (job) await runJobAttempt(store, job, retryDelayMs);
  }

  let activeAttempt = null;
  const timer = setInterval(() => {
    if (activeAttempt) return;

    activeAttempt = processNextJob()
      .catch((error) => console.error('Job worker failed:', error))
      .finally(() => {
        activeAttempt = null;
      });
  }, pollIntervalMs);

  return async function stopWorker() {
    clearInterval(timer);
    await activeAttempt;
  };
}
