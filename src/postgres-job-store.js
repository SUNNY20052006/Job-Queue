import { randomUUID } from 'node:crypto';
import { DEFAULT_RETRY_DELAY_MS, JOB_ERRORS, MAX_ATTEMPTS, readJob } from './job-record.js';

// Leave time for the 60-second Vercel worker invocation to terminate before reclaiming a job.
const ATTEMPT_LEASE_MS = 65_000;
const LOCK_NAMESPACE = 241073;

async function transaction(pool, work) {
  const client = await pool.connect();
  let rollbackError;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch((failure) => { rollbackError = failure; });
    throw error;
  } finally {
    client.release(rollbackError);
  }
}

function lockSubmission(client, id) {
  return client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_NAMESPACE, id]);
}

export function createPostgresJobStore(pool, publishJob) {
  let schemaReady;

  function initialize() {
    schemaReady ??= transaction(pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_NAMESPACE]);
      await client.query(`
        CREATE SCHEMA IF NOT EXISTS job_queue;
        CREATE TABLE IF NOT EXISTS job_queue.jobs (
          id UUID PRIMARY KEY,
          sequence BIGINT GENERATED ALWAYS AS IDENTITY,
          type TEXT NOT NULL,
          scenario TEXT NOT NULL,
          idempotency_key TEXT UNIQUE,
          status TEXT NOT NULL CHECK (
            status IN ('queued', 'running', 'retrying', 'completed', 'failed')
          ),
          attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND ${MAX_ATTEMPTS}),
          result TEXT,
          last_error TEXT,
          next_attempt_at BIGINT,
          lease_until BIGINT,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS jobs_recent ON job_queue.jobs (created_at DESC, sequence DESC);
      `);
    }).catch((error) => {
      schemaReady = undefined;
      throw error;
    });
    return schemaReady;
  }

  return {
    async enqueue({ type, scenario }, idempotencyKey) {
      await initialize();
      return transaction(pool, async (client) => {
        const id = randomUUID();
        const now = Date.now();
        const { rows: [row] } = await client.query(`
          INSERT INTO job_queue.jobs (
            id, type, scenario, idempotency_key, status, next_attempt_at, created_at, updated_at
          )
          VALUES ($1, $2, $3, $4, 'queued', $5, $5, $5)
          ON CONFLICT (idempotency_key) DO NOTHING
          RETURNING *
        `, [id, type, scenario, idempotencyKey, now]);

        if (row) {
          // The consumer waits for this transaction, even if the message arrives before commit.
          await lockSubmission(client, id);
          await publishJob(id);
          return { created: true, job: readJob(row) };
        }

        const existing = await client.query(
          'SELECT * FROM job_queue.jobs WHERE idempotency_key = $1',
          [idempotencyKey],
        );
        return { created: false, job: readJob(existing.rows[0]) };
      });
    },

    async get(id) {
      await initialize();
      const { rows } = await pool.query('SELECT * FROM job_queue.jobs WHERE id = $1', [id]);
      return readJob(rows[0]);
    },

    async listRecent() {
      await initialize();
      const { rows } = await pool.query(
        'SELECT * FROM job_queue.jobs ORDER BY created_at DESC, sequence DESC LIMIT 30',
      );
      return rows.map(readJob);
    },

    async claim(id) {
      await initialize();
      return transaction(pool, async (client) => {
        await lockSubmission(client, id);
        // Serialize claims across function instances so only one attempt runs at a time.
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', [LOCK_NAMESPACE + 1, 0]);
        const now = Date.now();
        await client.query(`
          UPDATE job_queue.jobs
          SET status = CASE WHEN attempts < $1 THEN 'retrying' ELSE 'failed' END,
              next_attempt_at = CASE WHEN attempts < $1 THEN $2::bigint ELSE NULL END,
              last_error = $3, lease_until = NULL, updated_at = $4
          WHERE status = 'running' AND lease_until <= $4
        `, [MAX_ATTEMPTS, now + DEFAULT_RETRY_DELAY_MS, JOB_ERRORS.ATTEMPT_INTERRUPTED, now]);

        const { rows: [claimed] } = await client.query(`
          UPDATE job_queue.jobs
          SET status = 'running', attempts = attempts + 1,
              next_attempt_at = NULL, lease_until = $2, updated_at = $3
          WHERE id = $1 AND status IN ('queued', 'retrying')
            AND next_attempt_at <= $3 AND attempts < $4
            AND NOT EXISTS (SELECT 1 FROM job_queue.jobs WHERE status = 'running')
          RETURNING *
        `, [id, now + ATTEMPT_LEASE_MS, now, MAX_ATTEMPTS]);
        if (claimed) return { claimed: true, job: readJob(claimed) };

        const { rows } = await client.query('SELECT * FROM job_queue.jobs WHERE id = $1', [id]);
        return { claimed: false, job: readJob(rows[0]) };
      });
    },

    async complete(id, result, attempts) {
      const { rowCount } = await pool.query(`
        UPDATE job_queue.jobs
        SET status = 'completed', result = $3, lease_until = NULL, updated_at = $4
        WHERE id = $1 AND attempts = $2 AND status = 'running'
      `, [id, attempts, JSON.stringify(result), Date.now()]);
      if (rowCount !== 1) throw new Error('The job attempt is no longer running.');
    },

    async failAttempt(job, errorCode, retryDelayMs) {
      const now = Date.now();
      const canRetry = job.attempts < MAX_ATTEMPTS;
      const { rowCount } = await pool.query(`
        UPDATE job_queue.jobs
        SET status = $3, last_error = $4, next_attempt_at = $5,
            lease_until = NULL, updated_at = $6
        WHERE id = $1 AND attempts = $2 AND status = 'running'
      `, [
        job.id, job.attempts, canRetry ? 'retrying' : 'failed', JOB_ERRORS[errorCode],
        canRetry ? now + retryDelayMs : null, now,
      ]);
      if (rowCount !== 1) throw new Error('The job attempt is no longer running.');
    },
  };
}
