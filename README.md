# Background Job Queue

A browser dashboard for running background jobs and following each attempt. Process sample company data, open a financial report, or watch how the queue handles a simulated delivery failure.

## Online demo

[Open the live Job Queue dashboard](https://job-queue-sigma.vercel.app)

## Dashboard preview

![Dashboard with three task cards and the latest completed and failed jobs](docs/screenshots/dashboard.png)

| Task | What happens |
| --- | --- |
| **Process data** | Fails on the first attempt and shows the actual number of rows processed after the retry succeeds. |
| **Generate report** | Opens a report in a new tab with company revenue, expenses, profit, and average annual salary by department. |
| **Send email** | Simulates a delivery failure and stops after three attempts. |

### Retry countdown

Open a row in **Job activity** to see its result, latest error, or scheduled retry. The default retry delay is five seconds.

![Job activity showing Process data scheduled to retry in five seconds](docs/screenshots/retry.jpg)

### Company report

The report summarizes 1,000 fictional employee records across six departments. The report totals and the processing count come from the same [sample dataset](src/company-records.json).

![Company totals and a table of average salary and profit by department](docs/screenshots/report.jpg)

## Try it in Postman

Import [Job Queue.postman_collection.json](postman/Job%20Queue.postman_collection.json) and set `baseUrl` to the address of the running API. Run a **Submit** request, then send **Check result and HTTP status**. The collection saves the most recent job ID automatically. Send the check again until the job reaches its final status.

**Submit a report that always fails** uses `POST /jobs?wait=true`. With an empty queue and the default retry delay, that request takes about 10 seconds and returns `422 Unprocessable Content` directly.

| Scenario | Expected final status | Attempts | Result HTTP status |
| --- | --- | ---: | --- |
| `success` | `completed` | 1 | `200 OK` |
| `fail-once` | `completed` | 2 | `200 OK` |
| `always-fail` | `failed` | 3 | `422 Unprocessable Content` |

**Submit a report that fails once** uses `POST /jobs?wait=first-attempt`. The submission returns `503 Service Unavailable` with `status: "retrying"`, `attempts: 1`, `lastErrorCode: "SIMULATED_REPORT_FAILURE"`, and a `nextAttemptAt` timestamp. After the five-second retry window, send **Check result and HTTP status** to see the completed report on attempt two.

To demonstrate validation, change the scenario to an unsupported value and expect `400 INVALID_JOB`. To demonstrate duplicate handling, add an `Idempotency-Key` header, send the same submit request twice, and compare the returned IDs.

## API

### Submit a job with `POST /jobs`

Set `Content-Type: application/json` and send both fields as strings.

```json
{
  "type": "sales-report",
  "scenario": "fail-once"
}
```

By default the server returns `202 Accepted`, a job object with status `queued`, and a `Location` header with the status URL. Other fields in the request body return `400 INVALID_JOB`.

| `type` | Accepted `scenario` values |
| --- | --- |
| `sales-report` | `success`, `fail-once`, `always-fail` |
| `send-email` | `always-fail` |
| `process-data` | `fail-once` |

Add `?wait=true` to hold the submission open for up to 30 seconds. The same request returns `200 OK` if the job completes or `422 Unprocessable Content` if it exhausts its attempts. If the job is still pending at the deadline, the API returns `202 Accepted` with its current state and the status URL. The worker keeps processing it.

Use `?wait=first-attempt` to also return as soon as an attempt fails and another is scheduled. In that case the submission returns `503 Service Unavailable` with the job ID and a `Retry-After` header. The worker automatically retries the same job. Use its status URL or result endpoint to check the outcome.

For repeat submissions, an optional `Idempotency-Key` header accepts 1 to 100 ASCII letters, digits, periods, underscores, or hyphens. The same key and payload return `200 OK` with the existing job's current state. Reusing the key with a different valid payload returns `409 Conflict`. Submissions without a key each create a new job.

### List recent jobs with `GET /jobs`

The response contains the 30 latest jobs in the `jobs` array, newest first. The dashboard polls this route to refresh Job activity.

### Check a job with `GET /jobs/{id}`

A known ID returns `200 OK` with the current job state. The example below shows a processing job that succeeded on its second attempt.

```json
{
  "id": "00000000-0000-4000-8000-000000000000",
  "type": "process-data",
  "scenario": "fail-once",
  "status": "completed",
  "attempts": 2,
  "maxAttempts": 3,
  "result": { "rowsProcessed": 1000 },
  "lastError": "The sample data source was unavailable on the first attempt.",
  "lastErrorCode": "SIMULATED_DATA_FAILURE",
  "nextAttemptAt": null,
  "createdAt": "2026-12-11T10:00:00.000Z",
  "updatedAt": "2026-12-11T10:00:05.100Z"
}
```

`attempts` counts each attempt as it starts. During `queued` and `retrying`, `nextAttemptAt` is the earliest time the worker may start the next attempt. The `result` is `null` until the job completes. The `lastError` and `lastErrorCode` fields retain the details of the most recent failed attempt, including after recovery. Timestamps use UTC.

### Get the outcome with `GET /jobs/{id}/result`

This endpoint returns the job object with an HTTP status for its outcome.

| Job state | HTTP status | Response details |
| --- | --- | --- |
| `queued` or `running` | `202 Accepted` | The result is pending |
| `retrying` | `503 Service Unavailable` | Error code `JOB_RETRYING`, details of the failed attempt, and a `Retry-After` header in seconds |
| `completed` | `200 OK` | The finished job result |
| `failed` | `422 Unprocessable Content` | Error code `JOB_FAILED` and details of the last failed attempt |

### Errors

Errors use the shape `{ "error": { "code": "...", "message": "..." } }`.

| HTTP status | When it applies |
| --- | --- |
| `400 Bad Request` | Malformed JSON, invalid job data, invalid job ID, or invalid idempotency key |
| `404 Not Found` | Unknown job ID or route |
| `409 Conflict` | An idempotency key was already used with a different job payload |
| `413 Payload Too Large` | JSON body exceeds 8 KB |
| `415 Unsupported Media Type` | Unsupported content type or encoding |
| `422 Unprocessable Content` | Job exhausted its attempts, as reported by the result endpoint |
| `500 Internal Server Error` | Unexpected server error |
| `503 Service Unavailable` | An attempt failed and another is scheduled, as reported by the result endpoint |

## How the queue works

Each company data job loads the JSON records into an in-memory SQLite database. Processing uses `COUNT(*)`. The report uses `SUM(revenue - expenses)` for profit and `AVG(annual_salary)` with `GROUP BY department` for department averages. The dashboard report button submits to `POST /reports`, which queues a report and redirects the new tab to its result page.

Express serves the same API in development and on Vercel. Both environments run one attempt at a time and use the same task handlers. A failed attempt schedules another try if attempts remain. After three failed attempts the job is marked `failed`.

Locally, a worker checks for work every 100 ms and stores job state in `data/jobs.sqlite`. On restart, an interrupted attempt counts toward the limit. Run one local server instance per database file. On Vercel, a queue message invokes the worker, and Postgres stores the results, retry state, and idempotency keys. Delivery can resume the job even after the browser closes.

## Deploy to Vercel

1. Push this repository to GitHub and import it in Vercel. Use the folder containing [`vercel.json`](vercel.json) as the project root. Vercel selects a supported Node.js version from the range in [`package.json`](package.json).
2. Connect a Postgres database through the Vercel Marketplace, or add its pooled connection string as `DATABASE_URL`. The app also accepts `POSTGRES_URL` from integrations that provide it. The connection needs permission to create the `job_queue` schema and its table on first use. [Vercel Postgres integrations](https://vercel.com/docs/postgres)
3. Deploy. The repository config builds the Tailwind CSS, serves the dashboard, and subscribes the worker to the `background-jobs` topic. The queue uses Vercel's linked-project credentials. [Vercel Queues](https://vercel.com/docs/queues)

For Supabase, use the shared transaction pooler's URI. The app bundles the public Supabase CA certificate and verifies the pooler's hostname. [Supabase SSL configuration](https://supabase.com/docs/guides/platform/ssl-enforcement)

Open the deployed URL and select **Process data**. The first attempt should show a retry countdown, followed by the row count. To verify the same API in Postman, set the collection's `baseUrl` to the deployed URL.

## Development

To work on the project, use Node.js 22.15 or later and run the following from the repository root.

```sh
npm ci
npm start
```

`npm start` builds the Tailwind stylesheet and serves the dashboard and API at `http://127.0.0.1:3000`. The local prototype requires no API keys.

To override the defaults, copy [`.env.example`](.env.example) to `.env`, change the settings, and restart the server.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Port on `127.0.0.1` |
| `JOB_DB_PATH` | `./data/jobs.sqlite` | SQLite database file used to store queued jobs and results |
| `RETRY_DELAY_MS` | `5000` | Delay between attempts in milliseconds |

### Tests

```sh
npm test
```

The tests start their own server and cover task outcomes, retry timing, request validation, duplicate submissions, and recovery after a restart. Set `TEST_DATABASE_URL` to a disposable Postgres database before running `npm test` to include the hosted job-store tests.
