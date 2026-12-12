import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Pool } from 'pg';
import { createPostgresJobStore } from '../src/postgres-job-store.js';
import { processQueuedJob } from '../src/queued-job.js';

const connectionString = process.env.TEST_DATABASE_URL;
const options = { skip: !connectionString && 'Set TEST_DATABASE_URL to a disposable Postgres database.' };

function setup(t, publishJob) {
  const pool = new Pool({ connectionString });
  const ids = [];
  t.after(async () => {
    try {
      if (ids.length) await pool.query('DELETE FROM job_queue.jobs WHERE id = ANY($1::uuid[])', [ids]);
    } finally {
      await pool.end();
    }
  });
  const store = createPostgresJobStore(pool, async (id) => {
    ids.push(id);
    await publishJob(id);
  });
  return { pool, store };
}

test('hosted jobs keep the five-second retry and ignore duplicate messages', options, async (t) => {
  const published = [];
  const { store } = setup(t, (id) => published.push(id));
  const request = { type: 'process-data', scenario: 'fail-once' };
  const key = randomUUID();
  const submissions = await Promise.all([store.enqueue(request, key), store.enqueue(request, key)]);
  const [{ job }] = submissions;
  assert.equal(submissions.filter(({ created }) => created).length, 1);
  assert.equal(submissions[1].job.id, job.id);
  assert.deepEqual(published, [job.id]);

  const retries = await Promise.all([processQueuedJob(store, job.id), processQueuedJob(store, job.id)]);
  assert.ok(retries.includes(5));
  const retrying = await store.get(job.id);
  assert.equal(retrying.status, 'retrying');
  assert.equal(retrying.attempts, 1);
  assert.equal(retrying.lastErrorCode, 'SIMULATED_DATA_FAILURE');
  assert.equal(Date.parse(retrying.nextAttemptAt) - Date.parse(retrying.updatedAt), 5000);
  await delay(Math.max(0, Date.parse(retrying.nextAttemptAt) - Date.now()) + 25);

  assert.equal(await processQueuedJob(store, job.id), null);
  assert.equal(await processQueuedJob(store, job.id), null);
  const completed = await store.get(job.id);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.attempts, 2);
  const records = JSON.parse(await readFile(new URL('../src/company-records.json', import.meta.url), 'utf8'));
  assert.equal(completed.result.rowsProcessed, records.length);
});

test('a queue publication failure rolls back submission and expired attempts recover', options, async (t) => {
  let queueAvailable = false;
  const { pool, store } = setup(t, () => {
    if (!queueAvailable) throw new Error('Queue unavailable');
  });
  const request = { type: 'sales-report', scenario: 'success' };
  const key = randomUUID();
  await assert.rejects(store.enqueue(request, key), /Queue unavailable/);

  queueAvailable = true;
  const { created, job } = await store.enqueue(request, key);
  assert.equal(created, true);
  const { claimed } = await store.claim(job.id);
  assert.equal(claimed, true);
  await pool.query('UPDATE job_queue.jobs SET lease_until = 0 WHERE id = $1', [job.id]);

  const retryAfter = await processQueuedJob(store, job.id);
  assert.ok(retryAfter >= 1 && retryAfter <= 5);
  const recovered = await store.get(job.id);
  assert.equal(recovered.status, 'retrying');
  assert.equal(recovered.attempts, 1);
  assert.equal(recovered.lastErrorCode, 'ATTEMPT_INTERRUPTED');
  assert.equal(Date.parse(recovered.nextAttemptAt) - Date.parse(recovered.updatedAt), 5000);
});
