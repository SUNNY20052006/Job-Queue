import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const MAX_ATTEMPTS = 3;

const JOB_ERRORS = {
  SIMULATED_REPORT_FAILURE: 'Simulated report generation failure.',
  REPORT_GENERATION_FAILED: 'Report generation failed.',
  SIMULATED_EMAIL_FAILURE: 'The simulated mail service rejected the message.',
  SIMULATED_DATA_FAILURE: 'The sample data source was unavailable on the first attempt.',
  TASK_EXECUTION_FAILED: 'The task could not be completed.',
  ATTEMPT_INTERRUPTED: 'The server stopped during this attempt.',
};

const ERROR_CODES_BY_MESSAGE = new Map(
  Object.entries(JOB_ERRORS).map(([code, message]) => [message, code]),
);

function readJob(row) {
  if (!row) return null;

  const lastError = row.last_error;
  const lastErrorCode = lastError === null
    ? null
    : ERROR_CODES_BY_MESSAGE.get(lastError) ?? 'REPORT_GENERATION_FAILED';
  const nextAttemptAt = row.next_attempt_at === null
    ? null
    : new Date(row.next_attempt_at).toISOString();

  return {
    id: row.id,
    type: row.type,
    scenario: row.scenario,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: MAX_ATTEMPTS,
    result: row.result === null ? null : JSON.parse(row.result),
    lastError,
    lastErrorCode,
    nextAttemptAt,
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

  const insertJob = db.prepare(`
    INSERT INTO jobs (
      id, type, scenario, idempotency_key, status, next_attempt_at, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING *
  `);
  const findByKey = db.prepare('SELECT * FROM jobs WHERE idempotency_key = ?');
  const findById = db.prepare('SELECT * FROM jobs WHERE id = ?');
  const findRecentJobs = db.prepare('SELECT * FROM jobs ORDER BY created_at DESC, rowid DESC LIMIT 30');

  const claimNextJob = db.prepare(`
    UPDATE jobs
    SET status = 'running',
        attempts = attempts + 1,
        next_attempt_at = NULL,
        updated_at = ?
    WHERE id = (
      SELECT id FROM jobs
      WHERE status IN ('queued', 'retrying') AND next_attempt_at <= ?
        AND attempts < ${MAX_ATTEMPTS}
      ORDER BY next_attempt_at, created_at, rowid
      LIMIT 1
    )
    RETURNING *
  `);
  const markCompleted = db.prepare(`
    UPDATE jobs
    SET status = 'completed', result = ?, updated_at = ?
    WHERE id = ?
  `);
  const recordFailure = db.prepare(`
    UPDATE jobs
    SET status = ?, last_error = ?, next_attempt_at = ?, updated_at = ?
    WHERE id = ?
  `);
  const recoverRunningJobs = db.prepare(`
    UPDATE jobs
    SET status = CASE WHEN attempts < ${MAX_ATTEMPTS} THEN 'retrying' ELSE 'failed' END,
        next_attempt_at = CASE WHEN attempts < ${MAX_ATTEMPTS} THEN ? ELSE NULL END,
        last_error = ?, updated_at = ?
    WHERE status = 'running'
  `);

  return {
    enqueue({ type, scenario }, idempotencyKey) {
      const now = Date.now();
      const row = insertJob.get(randomUUID(), type, scenario, idempotencyKey, now, now, now);
      if (row) return { created: true, job: readJob(row) };

      return { created: false, job: readJob(findByKey.get(idempotencyKey)) };
    },
    get(id) {
      return readJob(findById.get(id));
    },
    listRecent() {
      return findRecentJobs.all().map(readJob);
    },
    claimNext() {
      const now = Date.now();
      return readJob(claimNextJob.get(now, now));
    },
    complete(id, result) {
      markCompleted.run(JSON.stringify(result), Date.now(), id);
    },
    failAttempt(job, errorCode, retryDelayMs) {
      const now = Date.now();
      const canRetry = job.attempts < MAX_ATTEMPTS;
      const status = canRetry ? 'retrying' : 'failed';
      const nextAttemptAt = canRetry ? now + retryDelayMs : null;

      recordFailure.run(status, JOB_ERRORS[errorCode], nextAttemptAt, now, job.id);
    },
    recoverInterruptedJobs(retryDelayMs) {
      const now = Date.now();
      recoverRunningJobs.run(now + retryDelayMs, JOB_ERRORS.ATTEMPT_INTERRUPTED, now);
    },
    close() {
      db.close();
    },
  };
}
