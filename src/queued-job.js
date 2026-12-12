import { runJobAttempt } from './job-attempt.js';
import { DEFAULT_RETRY_DELAY_MS } from './job-record.js';

export async function processQueuedJob(store, id) {
  const { claimed, job } = await store.claim(id);
  if (!job || job.status === 'completed' || job.status === 'failed') return null;

  if (!claimed) {
    const remaining = job.nextAttemptAt ? Date.parse(job.nextAttemptAt) - Date.now() : 0;
    return Math.max(1, Math.ceil(remaining / 1000));
  }

  const retry = await runJobAttempt(store, job, DEFAULT_RETRY_DELAY_MS);
  return retry ? DEFAULT_RETRY_DELAY_MS / 1000 : null;
}
