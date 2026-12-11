import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { openJobStore } from '../src/job-store.js';
import { startWorker } from '../src/worker.js';

const records = JSON.parse(await readFile(new URL('../src/company-records.json', import.meta.url), 'utf8'));
const sum = (rows, field) => rows.reduce((total, row) => total + row[field], 0);
const averageSalary = (rows) => rows.length ? Number((sum(rows, 'annualSalary') / rows.length).toFixed(2)) : null;

const report = {
  employeeCount: records.length,
  totalRevenue: sum(records, 'revenue'),
  totalExpenses: sum(records, 'expenses'),
  totalProfit: sum(records, 'revenue') - sum(records, 'expenses'),
  averageSalary: averageSalary(records),
  currency: 'INR',
  departments: [...new Set(records.map((row) => row.department))].sort().map((department) => {
    const employees = records.filter((row) => row.department === department);
    return {
      department,
      employeeCount: employees.length,
      averageSalary: averageSalary(employees),
      profit: sum(employees, 'revenue') - sum(employees, 'expenses'),
    };
  }),
};
const jobRequest = (scenario) => ({ type: 'sales-report', scenario });

async function setup(t, workerOptions = { retryDelayMs: 40, pollIntervalMs: 10 }) {
  const store = openJobStore(':memory:');
  const stopWorker = startWorker(store, workerOptions);
  const server = createApp(store).listen(0, '127.0.0.1');
  t.after(async () => {
    await stopWorker();
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  await once(server, 'listening');

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    get: (path) => fetch(baseUrl + path),
    startReport: () => fetch(baseUrl + '/reports', { method: 'POST', redirect: 'manual' }),
    post: (body, headers = {}, query = '') => fetch(baseUrl + '/jobs' + query, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body,
    }),
  };
}

async function waitForJob(get, path, status, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await get(path);
    assert.equal(response.status, 200);
    const job = await response.json();
    if (job.status === status) return job;
    if (job.status === 'failed' || job.status === 'completed') {
      assert.fail(`Job reached ${job.status} instead of ${status}.`);
    }
    await delay(10);
  }
  assert.fail(`Job did not reach ${status} in time.`);
}

for (const [scenario, status, attempts] of [
  ['success', 'completed', 1],
  ['fail-once', 'completed', 2],
  ['always-fail', 'failed', 3],
]) {
  test(`${scenario} reaches ${status} after ${attempts} attempt(s)`, async (t) => {
    const api = await setup(t);
    const response = await api.post(JSON.stringify(jobRequest(scenario)));
    assert.equal(response.status, 202);
    const accepted = await response.json();
    assert.equal(accepted.status, 'queued');
    assert.equal(accepted.attempts, 0);
    assert.equal(accepted.maxAttempts, 3);
    const location = response.headers.get('Location');
    assert.equal(location, `/jobs/${accepted.id}`);

    const job = await waitForJob(api.get, location, status);
    assert.equal(job.attempts, attempts);
    assert.equal(job.nextAttemptAt, null);
    assert.deepEqual(job.result, status === 'completed' ? report : null);
    assert.equal(job.lastError, scenario === 'success' ? null : 'Simulated report generation failure.');
    assert.equal(job.lastErrorCode, scenario === 'success' ? null : 'SIMULATED_REPORT_FAILURE');

    const result = await api.get(location + '/result');
    const { error, ...resultJob } = await result.json();
    assert.equal(result.status, status === 'completed' ? 200 : 422);
    assert.deepEqual(resultJob, job);

    if (status === 'failed') {
      assert.equal(error.code, 'JOB_FAILED');
      await delay(70);
      assert.deepEqual(await (await api.get(location)).json(), job);
    }
  });
}

test('a fail-once submission can show 503 before retrying five seconds later', async (t) => {
  const api = await setup(t, { pollIntervalMs: 10 });
  const submitted = await api.post(JSON.stringify(jobRequest('fail-once')), {}, '?wait=first-attempt');
  assert.equal(submitted.status, 503);
  const location = submitted.headers.get('Location');
  const retryAfter = Number(submitted.headers.get('Retry-After'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 5);
  const retrying = await submitted.json();
  assert.equal(retrying.status, 'retrying');
  assert.equal(retrying.attempts, 1);
  assert.equal(retrying.lastErrorCode, 'SIMULATED_REPORT_FAILURE');
  assert.equal(retrying.error.code, 'JOB_RETRYING');
  assert.equal(Date.parse(retrying.nextAttemptAt) - Date.parse(retrying.updatedAt), 5_000);

  const pending = await api.get(location + '/result');
  assert.equal(pending.status, 503);
  assert.deepEqual(await pending.json(), retrying);

  const completed = await waitForJob(api.get, location, 'completed', 7_000);
  assert.equal(completed.attempts, 2);
  assert.ok(Date.parse(completed.updatedAt) >= Date.parse(retrying.nextAttemptAt));
  const result = await api.get(location + '/result');
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), completed);
});

test('a waiting submission returns the final outcome on the same request', async (t) => {
  const api = await setup(t);
  const scenarios = [
    ['always-fail', 422, 'failed', 3],
    ['fail-once', 200, 'completed', 2],
  ];
  for (const [scenario, code, status, attempts] of scenarios) {
    const response = await api.post(JSON.stringify(jobRequest(scenario)), {}, '?wait=true');
    assert.equal(response.status, code);
    const job = await response.json();
    assert.equal(job.status, status);
    assert.equal(job.attempts, attempts);
    assert.equal(response.headers.get('Location'), `/jobs/${job.id}`);
    if (status === 'failed') assert.equal(job.error.code, 'JOB_FAILED');
  }
});

test('dashboard tasks share the queue and retain their distinct results', async (t) => {
  const api = await setup(t);
  const dataResponse = await api.post(JSON.stringify({ type: 'process-data', scenario: 'fail-once' }));
  const emailResponse = await api.post(JSON.stringify({ type: 'send-email', scenario: 'always-fail' }));
  assert.equal(dataResponse.status, 202);
  assert.equal(emailResponse.status, 202);

  const processed = await waitForJob(api.get, dataResponse.headers.get('Location'), 'completed');
  assert.equal(processed.attempts, 2);
  assert.equal(processed.lastErrorCode, 'SIMULATED_DATA_FAILURE');
  assert.deepEqual(processed.result, { rowsProcessed: records.length });

  const failed = await waitForJob(api.get, emailResponse.headers.get('Location'), 'failed');
  assert.equal(failed.attempts, 3);
  assert.equal(failed.lastErrorCode, 'SIMULATED_EMAIL_FAILURE');
  assert.equal(failed.result, null);

  const recent = await api.get('/jobs');
  assert.equal(recent.status, 200);
  assert.deepEqual((await recent.json()).jobs, [failed, processed]);

  const unsupported = await api.post(JSON.stringify({ type: 'send-email', scenario: 'success' }));
  assert.equal(unsupported.status, 400);
});

test('the dashboard report form queues a job and redirects to its report page', async (t) => {
  const api = await setup(t);
  const response = await api.startReport();
  assert.equal(response.status, 303);
  const location = response.headers.get('Location');
  assert.match(location, /^\/report\.html\?id=[\w-]+$/);

  const page = await api.get(location);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Company report/);

  const id = new URL(location, 'http://localhost').searchParams.get('id');
  const completed = await waitForJob(api.get, `/jobs/${id}`, 'completed');
  assert.equal(completed.attempts, 1);
  assert.deepEqual(completed.result, report);
});

test('invalid requests return consistent errors', async (t) => {
  const api = await setup(t);
  const cases = [
    [await api.post('{"type":'), 400, 'INVALID_JSON'],
    [await api.post(JSON.stringify(jobRequest('unknown'))), 400, 'INVALID_JOB'],
    [await api.post(JSON.stringify(jobRequest('success')), {}, '?wait=unknown'), 400, 'INVALID_WAIT'],
    [await api.post(JSON.stringify(jobRequest('success')), { 'Idempotency-Key': 'bad key' }),
      400, 'INVALID_IDEMPOTENCY_KEY'],
    [await api.post('hello', { 'Content-Type': 'text/plain' }), 415, 'UNSUPPORTED_MEDIA_TYPE'],
    [await api.post(JSON.stringify('x'.repeat(9000))), 413, 'BODY_TOO_LARGE'],
    [await api.get('/jobs/wrong-id'), 400, 'INVALID_JOB_ID'],
    [await api.get('/jobs/00000000-0000-4000-8000-000000000000'), 404, 'JOB_NOT_FOUND'],
    [await api.get('/jobs/00000000-0000-4000-8000-000000000000/result'), 404, 'JOB_NOT_FOUND'],
  ];
  for (const [response, status, code] of cases) {
    assert.equal(response.status, status);
    const { error } = await response.json();
    assert.equal(error.code, code);
    assert.ok(error.message);
  }
});

test('repeated submissions reuse a key or create a new job without one', async (t) => {
  const api = await setup(t);
  const body = JSON.stringify(jobRequest('success'));
  const headers = { 'Idempotency-Key': 'example-report' };
  const responses = await Promise.all([api.post(body, headers), api.post(body, headers)]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 202]);
  const [first, second] = await Promise.all(responses.map((response) => response.json()));
  assert.equal(first.id, second.id);

  const changed = await api.post(JSON.stringify(jobRequest('fail-once')), headers);
  assert.equal(changed.status, 409);
  assert.equal((await changed.json()).error.code, 'IDEMPOTENCY_CONFLICT');

  const newSubmission = await api.post(body);
  assert.equal(newSubmission.status, 202);
  assert.notEqual((await newSubmission.json()).id, first.id);

  const completed = await waitForJob(api.get, `/jobs/${first.id}`, 'completed');
  const replay = await api.post(body, headers);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), completed);
});

test('reopening the database preserves jobs and the worker recovers interrupted attempts', async (t) => {
  await mkdir('data', { recursive: true });
  const directory = await mkdtemp(join('data', 'test-'));
  const filename = join(directory, 'jobs.sqlite');
  t.after(async () => {
    await rm(filename, { force: true });
    await rmdir(directory);
  });

  const store = openJobStore(filename);
  const canRetry = store.enqueue(jobRequest('fail-once'), 'retry-after-restart').job;
  const exhausted = store.enqueue(jobRequest('always-fail'), null).job;
  assert.equal(store.claimNext().id, canRetry.id);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const claimed = store.claimNext();
    assert.equal(claimed.id, exhausted.id);
    assert.equal(claimed.attempts, attempt);
    if (attempt < 3) store.failAttempt(claimed, 'SIMULATED_REPORT_FAILURE', 0);
  }
  store.close();

  const reopened = openJobStore(filename);
  const stopWorker = startWorker(reopened, { retryDelayMs: 20, pollIntervalMs: 10 });
  try {
    const replay = reopened.enqueue(jobRequest('fail-once'), 'retry-after-restart');
    assert.equal(replay.created, false);
    assert.equal(replay.job.id, canRetry.id);
    assert.equal(replay.job.status, 'retrying');
    assert.equal(replay.job.attempts, 1);
    assert.equal(replay.job.lastErrorCode, 'ATTEMPT_INTERRUPTED');

    const failed = reopened.get(exhausted.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.attempts, 3);
    assert.equal(failed.nextAttemptAt, null);

    const deadline = Date.now() + 3000;
    while (reopened.get(canRetry.id).status !== 'completed' && Date.now() < deadline) {
      await delay(10);
    }
    const recovered = reopened.get(canRetry.id);
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.attempts, 2);
    assert.deepEqual(recovered.result, report);
    assert.deepEqual(reopened.get(exhausted.id), failed);
  } finally {
    await stopWorker();
    reopened.close();
  }
});
