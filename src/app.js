import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { REPORT_TYPE, SCENARIOS } from './report.js';

const JOB_ID = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._-]{1,100}$/;

function sendError(response, status, code, message) {
  return response.status(status).json({ error: { code, message } });
}

function isValidJob(body) {
  return body && Object.keys(body).length === 2
    && body.type === REPORT_TYPE && SCENARIOS.includes(body.scenario);
}

function sendJobResult(response, job) {
  if (job.status === 'completed') return response.json(job);
  if (job.status === 'retrying') {
    const secondsUntilRetry = Math.max(1, Math.ceil((Date.parse(job.nextAttemptAt) - Date.now()) / 1000));
    return response.set('Retry-After', String(secondsUntilRetry)).status(503).json({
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

async function sendWhenReady(response, store, job, wait) {
  const deadline = performance.now() + 30_000;
  let current = job;
  while (!response.destroyed) {
    if (current.status === 'completed' || current.status === 'failed'
      || (wait === 'first-attempt' && current.status === 'retrying')) {
      return sendJobResult(response, current);
    }
    if (performance.now() >= deadline) return response.status(202).json(current);

    await delay(50);
    if (!response.destroyed) current = store.get(job.id);
  }
}

export function createApp(store) {
  const app = express();
  app.disable('x-powered-by');

  app.post('/jobs', express.json({ limit: '8kb' }), (request, response) => {
    if (request.is('application/json') === false) {
      return sendError(response, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Use Content-Type: application/json.');
    }
    if (!isValidJob(request.body)) {
      return sendError(
        response, 400, 'INVALID_JOB',
        `Send type "${REPORT_TYPE}" and scenario "${SCENARIOS.join('", "')}".`,
      );
    }

    const { wait } = request.query;
    if (wait !== undefined && !['true', 'false', 'first-attempt'].includes(wait)) {
      return sendError(response, 400, 'INVALID_WAIT', 'Use wait=true, wait=false, or wait=first-attempt.');
    }

    const key = request.get('Idempotency-Key') ?? null;
    if (key !== null && !IDEMPOTENCY_KEY.test(key)) {
      return sendError(
        response, 400, 'INVALID_IDEMPOTENCY_KEY',
        'Use 1 to 100 ASCII letters, digits, periods, underscores, or hyphens.',
      );
    }

    const { created, job } = store.enqueue(request.body, key);
    if (!created && (job.type !== request.body.type || job.scenario !== request.body.scenario)) {
      return sendError(response, 409, 'IDEMPOTENCY_CONFLICT', 'This key belongs to a different request.');
    }

    response.location(`/jobs/${job.id}`);
    if (wait === 'true' || wait === 'first-attempt') {
      return sendWhenReady(response, store, job, wait);
    }

    return response.status(created ? 202 : 200).json(job);
  });

  app.param('id', (request, response, next, id) => {
    if (!JOB_ID.test(id)) {
      return sendError(response, 400, 'INVALID_JOB_ID', 'Use the job ID returned by POST /jobs.');
    }

    const job = store.get(id);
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
