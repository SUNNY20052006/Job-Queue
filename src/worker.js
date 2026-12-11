import { runTask, SimulatedJobError } from './tasks.js';

export const DEFAULT_RETRY_DELAY_MS = 5_000;

export function startWorker(store, { retryDelayMs = DEFAULT_RETRY_DELAY_MS, pollIntervalMs = 100 } = {}) {
  store.recoverInterruptedJobs(retryDelayMs);

  async function processNextJob() {
    const job = store.claimNext();
    if (!job) return;

    let result;
    try {
      result = await runTask(job);
    } catch (error) {
      const isSimulatedFailure = error instanceof SimulatedJobError;
      if (!isSimulatedFailure) {
        console.error('Could not complete job', job.id, error);
      }

      const fallbackCode = job.type === 'sales-report' ? 'REPORT_GENERATION_FAILED' : 'TASK_EXECUTION_FAILED';
      const errorCode = isSimulatedFailure ? error.code : fallbackCode;
      store.failAttempt(job, errorCode, retryDelayMs);
      return;
    }

    store.complete(job.id, result);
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
