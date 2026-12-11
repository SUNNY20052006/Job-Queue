import { generateReport, SimulatedReportError } from './report.js';

export const DEFAULT_RETRY_DELAY_MS = 10_000;

export function startWorker(store, { retryDelayMs = DEFAULT_RETRY_DELAY_MS, pollIntervalMs = 100 } = {}) {
  store.recoverInterruptedJobs(retryDelayMs);

  async function processNextJob() {
    const job = store.claimNext();
    if (!job) return;

    let result;
    try {
      result = await generateReport(job);
    } catch (error) {
      const simulated = error instanceof SimulatedReportError;
      if (!simulated) console.error('Could not generate report for job', job.id, error);
      const errorCode = simulated ? 'SIMULATED_REPORT_FAILURE' : 'REPORT_GENERATION_FAILED';
      store.failAttempt(job, errorCode, retryDelayMs);
      return;
    }

    store.complete(job.id, result);
  }

  let activeJob = null;
  const timer = setInterval(() => {
    if (activeJob) return;

    activeJob = processNextJob()
      .catch((error) => console.error('Job worker failed:', error))
      .finally(() => { activeJob = null; });
  }, pollIntervalMs);

  return async function stopWorker() {
    clearInterval(timer);
    await activeJob;
  };
}
