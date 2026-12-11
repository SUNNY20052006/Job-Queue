import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const MAX_ATTEMPTS = 3;

const JOB_ERRORS = {
  SIMULATED_REPORT_FAILURE: 'Simulated report generation failure.',
  REPORT_GENERATION_FAILED: 'Report generation failed.',
  ATTEMPT_INTERRUPTED: 'The server stopped during this attempt.',
};

function asJob(row) {
  if (!row) return null;

  return {
    id: row.id,
    type: row.type,
    scenario: row.scenario,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: MAX_ATTEMPTS,
    result: row.result === null ? null : JSON.parse(row.result),
    lastError: row.last_error,
    lastErrorCode: row.last_error === null ? null
      : Object.keys(JOB_ERRORS).find((code) => JOB_ERRORS[code] === row.last_error)
        ?? 'REPORT_GENERATION_FAILED',
    nextAttemptAt: row.next_attempt_at === null
      ? null
      : new Date(row.next_attempt_at).toISOString(),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export function openJobStore(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY NOT NULL,
      type TEXT NOT NULL,
      scenario TEXT NOT NULL,
      idempotency_key TEXT UNIQUE,
      status TEXT NOT NULL CHECK (
        status IN ('queued', 'running', 'retrying', 'completed', 'failed')
      ),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND ${MAX_ATTEMPTS}),
      result TEXT,
      last_error TEXT,
      next_attempt_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  const insert = db.prepare(`
    INSERT INTO jobs (
      id, type, scenario, idempotency_key, status, next_attempt_at, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING *
  `);
  const selectByKey = db.prepare('SELECT * FROM jobs WHERE idempotency_key = ?');
  const selectById = db.prepare('SELECT * FROM jobs WHERE id = ?');
  const claim = db.prepare(`
    UPDATE jobs SET status = 'running', attempts = attempts + 1,
      next_attempt_at = NULL, updated_at = ?
    WHERE id = (
      SELECT id FROM jobs
      WHERE status IN ('queued', 'retrying') AND next_attempt_at <= ?
        AND attempts < ${MAX_ATTEMPTS}
      ORDER BY next_attempt_at, created_at, rowid
      LIMIT 1
    )
    RETURNING *
  `);
  const complete = db.prepare(`
    UPDATE jobs SET status = 'completed', result = ?, updated_at = ? WHERE id = ?
  `);
  const failAttempt = db.prepare(`
    UPDATE jobs SET status = ?, last_error = ?, next_attempt_at = ?, updated_at = ?
    WHERE id = ?
  `);
  const recover = db.prepare(`
    UPDATE jobs
    SET status = CASE WHEN attempts < ${MAX_ATTEMPTS} THEN 'retrying' ELSE 'failed' END,
        next_attempt_at = CASE WHEN attempts < ${MAX_ATTEMPTS} THEN ? ELSE NULL END,
        last_error = ?, updated_at = ?
    WHERE status = 'running'
  `);

  return {
    enqueue({ type, scenario }, key) {
      const now = Date.now();
      const row = insert.get(randomUUID(), type, scenario, key, now, now, now);
      if (row) return { created: true, job: asJob(row) };

      return { created: false, job: asJob(selectByKey.get(key)) };
    },
    get(id) {
      return asJob(selectById.get(id));
    },
    claimNext() {
      const now = Date.now();
      return asJob(claim.get(now, now));
    },
    complete(id, result) {
      complete.run(JSON.stringify(result), Date.now(), id);
    },
    failAttempt(job, errorCode, retryDelayMs) {
      const now = Date.now();
      const canRetry = job.attempts < MAX_ATTEMPTS;
      failAttempt.run(
        canRetry ? 'retrying' : 'failed',
        JOB_ERRORS[errorCode],
        canRetry ? now + retryDelayMs : null,
        now,
        job.id,
      );
    },
    recoverInterruptedJobs(retryDelayMs) {
      const now = Date.now();
      recover.run(now + retryDelayMs, JOB_ERRORS.ATTEMPT_INTERRUPTED, now);
    },
    close() {
      db.close();
    },
  };
}
