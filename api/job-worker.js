import { QueueClient } from '@vercel/queue';
import { processQueuedJob } from '../src/queued-job.js';
import { getVercelJobStore } from '../src/vercel-jobs.js';

class RetryJob extends Error {
  constructor(afterSeconds) {
    super('The job is scheduled for another attempt.');
    this.afterSeconds = afterSeconds;
  }
}

const queue = new QueueClient();

export default queue.handleNodeCallback(async ({ id }) => {
  const afterSeconds = await processQueuedJob(getVercelJobStore(), id);
  if (afterSeconds !== null) throw new RetryJob(afterSeconds);
}, {
  retry(error) {
    if (error instanceof RetryJob) return { afterSeconds: error.afterSeconds };
  },
});
