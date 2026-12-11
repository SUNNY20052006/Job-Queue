import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { openJobStore } from '../src/job-store.js';
import { startWorker } from '../src/worker.js';

const report = { orderCount: 3, totalInPaise: 284800, currency: 'INR' };
const jobRequest = (scenario) => ({ type: 'sales-report', scenario });

async function setup(t) {
  const store = openJobStore(':memory:');
  const stopWorker = startWorker(store, { retryDelayMs: 40, pollIntervalMs: 10 });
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
    post: (body, headers = {}) => fetch(baseUrl + '/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body,
    }),
  };
}

async function waitForJob(get, path, status) {
  const deadline = Date.now() + 3000;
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

    if (status === 'failed') {
      await delay(70);
      assert.deepEqual(await (await api.get(location)).json(), job);
    }
  });
}

test('invalid requests return consistent errors', async (t) => {
  const api = await setup(t);
  const cases = [
    [await api.post('{"type":'), 400, 'INVALID_JSON'],
    [await api.post(JSON.stringify(jobRequest('unknown'))), 400, 'INVALID_JOB'],
    [await api.post(JSON.stringify(jobRequest('success')), { 'Idempotency-Key': 'bad key' }),
      400, 'INVALID_IDEMPOTENCY_KEY'],
    [await api.post('hello', { 'Content-Type': 'text/plain' }), 415, 'UNSUPPORTED_MEDIA_TYPE'],
    [await api.post(JSON.stringify('x'.repeat(9000))), 413, 'BODY_TOO_LARGE'],
    [await api.get('/jobs/wrong-id'), 400, 'INVALID_JOB_ID'],
    [await api.get('/jobs/00000000-0000-4000-8000-000000000000'), 404, 'JOB_NOT_FOUND'],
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
    if (attempt < 3) store.failAttempt(claimed, 'Simulated report generation failure.', 0);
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
