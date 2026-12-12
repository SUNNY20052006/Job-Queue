export const MAX_ATTEMPTS = 3;
export const DEFAULT_RETRY_DELAY_MS = 5_000;

export const JOB_ERRORS = {
  SIMULATED_REPORT_FAILURE: 'Simulated report generation failure.',
  REPORT_GENERATION_FAILED: 'Report generation failed.',
  SIMULATED_EMAIL_FAILURE: 'The simulated mail service rejected the message.',
  SIMULATED_DATA_FAILURE: 'The sample data source was unavailable on the first attempt.',
  TASK_EXECUTION_FAILED: 'The task could not be completed.',
  ATTEMPT_INTERRUPTED: 'The server stopped during this attempt.',
};

const errorCodes = new Map(Object.entries(JOB_ERRORS).map(([code, message]) => [message, code]));

export function readJob(row) {
  if (!row) return null;

  const lastError = row.last_error;
  const lastErrorCode = lastError === null
    ? null
    : errorCodes.get(lastError) ?? 'REPORT_GENERATION_FAILED';
  const nextAttemptAt = row.next_attempt_at === null
    ? null
    : new Date(Number(row.next_attempt_at)).toISOString();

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
    createdAt: new Date(Number(row.created_at)).toISOString(),
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
  };
}
