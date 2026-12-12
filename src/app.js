import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { supportsTask } from './tasks.js';

const JOB_ID = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._-]{1,100}$/;
const WAIT_OPTIONS = ['true', 'false', 'first-attempt'];
const RESPONSE_WAIT_MS = 30_000;
const STATUS_POLL_MS = 50;
const dashboardDirectory = fileURLToPath(new URL('../public/', import.meta.url));

function sendError(response, status, code, message) {
  return response.status(status).json({ error: { code, message } });
}

function isValidJob(body) {
  return body
    && Object.keys(body).length === 2
    && supportsTask(body.type, body.scenario);
}

function sendJobResult(response, job) {
  if (job.status === 'completed') return response.json(job);

  if (job.status === 'retrying') {
    const millisecondsUntilRetry = Date.parse(job.nextAttemptAt) - Date.now();
    const retryAfter = Math.max(1, Math.ceil(millisecondsUntilRetry / 1000));

    return response.set('Retry-After', String(retryAfter)).status(503).json({
      ...job,
      error: { code: 'JOB_RETRYING', message: 'An attempt failed. The next attempt is scheduled.' },
    });
  }

  if (job.status === 'failed') {
    return response.status(422).json({
      ...job,
      error: { code: 'JOB_FAILED', message: 'The job exhausted its attempts.' },
    });
  }

  return response.status(202).json(job);
}

async function waitForJobResponse(response, store, job, wait) {
  const deadline = performance.now() + RESPONSE_WAIT_MS;
  let currentJob = job;

  while (!response.destroyed) {
    const finished = currentJob.status === 'completed' || currentJob.status === 'failed';
    const shouldShowRetry = wait === 'first-attempt' && currentJob.status === 'retrying';
    if (finished || shouldShowRetry) return sendJobResult(response, currentJob);

    if (performance.now() >= deadline) {
      return response.status(202).json(currentJob);
    }

    await delay(STATUS_POLL_MS);
    if (!response.destroyed) currentJob = await store.get(job.id);
  }
}

export function createApp(store, { serveDashboard = true } = {}) {
  const app = express();
  app.disable('x-powered-by');
  if (serveDashboard) app.use(express.static(dashboardDirectory));

  app.post('/reports', async (request, response) => {
    const { job } = await store.enqueue({ type: 'sales-report', scenario: 'success' }, null);
    return response.redirect(303, `/report.html?id=${job.id}`);
  });

  app.post('/jobs', express.json({ limit: '8kb' }), async (request, response) => {
    if (request.is('application/json') === false) {
      return sendError(response, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Use Content-Type: application/json.');
    }

    const { body } = request;
    if (!isValidJob(body)) {
      const message = 'Send a supported task type and scenario.';
      return sendError(response, 400, 'INVALID_JOB', message);
    }

    const { wait } = request.query;
    if (wait !== undefined && !WAIT_OPTIONS.includes(wait)) {
      return sendError(response, 400, 'INVALID_WAIT', 'Use wait=true, wait=false, or wait=first-attempt.');
    }

    const idempotencyKey = request.get('Idempotency-Key') ?? null;
    if (idempotencyKey !== null && !IDEMPOTENCY_KEY.test(idempotencyKey)) {
      const message = 'Use 1 to 100 ASCII letters, digits, periods, underscores, or hyphens.';
      return sendError(response, 400, 'INVALID_IDEMPOTENCY_KEY', message);
    }

    const { created, job } = await store.enqueue(body, idempotencyKey);
    const matchesRequest = job.type === body.type && job.scenario === body.scenario;
    if (!created && !matchesRequest) {
      return sendError(response, 409, 'IDEMPOTENCY_CONFLICT', 'This key belongs to a different request.');
    }

    response.location(`/jobs/${job.id}`);
    if (wait === 'true' || wait === 'first-attempt') {
      return waitForJobResponse(response, store, job, wait);
    }

    return response.status(created ? 202 : 200).json(job);
  });

  app.get('/jobs', async (request, response) => {
    return response.set('Cache-Control', 'no-store').json({ jobs: await store.listRecent() });
  });

  app.param('id', async (request, response, next, id) => {
    if (!JOB_ID.test(id)) {
      return sendError(response, 400, 'INVALID_JOB_ID', 'Use the job ID returned by POST /jobs.');
    }

    const job = await store.get(id);
    if (!job) return sendError(response, 404, 'JOB_NOT_FOUND', 'No job has this ID.');

    response.locals.job = job;
    response.set('Cache-Control', 'no-store');
    return next();
  });

  app.get('/jobs/:id', (request, response) => response.json(response.locals.job));

  app.get('/jobs/:id/result', (request, response) => sendJobResult(response, response.locals.job));

  app.use((request, response) => sendError(response, 404, 'ROUTE_NOT_FOUND', 'Route not found.'));

  app.use((error, request, response, next) => {
    if (response.headersSent) return next(error);

    if (error.type === 'entity.parse.failed') {
      return sendError(response, 400, 'INVALID_JSON', 'Send a valid JSON object.');
    }
    if (error.status === 413) {
      return sendError(response, 413, 'BODY_TOO_LARGE', 'The request body must be at most 8 KB.');
    }
    if (error.status === 415) {
      return sendError(response, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Send JSON with a supported encoding.');
    }
    if (error.status === 400) {
      return sendError(response, 400, 'INVALID_REQUEST', 'The request could not be read.');
    }

    console.error('API request failed:', error);
    return sendError(response, 500, 'INTERNAL_ERROR', 'The request could not be completed.');
  });

  return app;
}
