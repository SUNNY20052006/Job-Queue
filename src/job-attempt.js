import { runTask, SimulatedJobError } from './tasks.js';

export async function runJobAttempt(store, job, retryDelayMs) {
  let result;
  try {
    result = await runTask(job);
  } catch (error) {
    const simulated = error instanceof SimulatedJobError;
    if (!simulated) console.error('Could not complete job', job.id, error);

    const fallbackCode = job.type === 'sales-report' ? 'REPORT_GENERATION_FAILED' : 'TASK_EXECUTION_FAILED';
    await store.failAttempt(job, simulated ? error.code : fallbackCode, retryDelayMs);
    return job.attempts < job.maxAttempts;
  }

  await store.complete(job.id, result, job.attempts);
  return false;
}
