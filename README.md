# Background Job Queue

## Implementation summary

The prototype uses Node.js and Express for the REST API, SQLite for job storage and report queries, and HTML, Tailwind CSS, and vanilla JavaScript for the dashboard. A background worker picks up submitted jobs, saves their progress, and waits five seconds by default before retrying a failure, with up to three attempts per job.

Process data fails once, then counts the rows in the current dataset and shows the actual count. Generate report opens a new tab with company profit and average salary by department, calculated using SQL. Send email simulates a failure on every attempt without sending an email.

The dashboard shows job progress, results, and errors. The API can also be tested in Postman. Its result endpoint returns `202` for pending work, `503` while a retry is scheduled, `200` on success, and `422` after a terminal failure.

## Run locally

Use Node.js 22.15 or later and run these commands from the repository root.

```powershell
npm ci
npm start
```

Open `http://127.0.0.1:3000` to use the dashboard. The start command builds Tailwind CSS before launching Express. Keep the server running while you use the dashboard or Postman. To run the automated tests from another terminal, use `npm test`.

| Dashboard task | Outcome |
| --- | --- |
| Process data | Fails once, then loads the company data and reports the actual number of rows processed |
| Generate report | Opens a report tab with company profit, revenue, expenses, and average annual salary by department |
| Send email | Simulates a rejected email and fails after three attempts without sending a real message |

Job activity updates automatically. Open any row to see its result, latest error, or scheduled retry.

Process data and Generate report read [the fictional company dataset](src/company-records.json) fresh on each successful run. It starts with 1,000 employee records across six departments. Each row has an annual salary and allocated revenue and expenses in INR. Expenses already include payroll. Edit the JSON array and start a new job to see the updated row count or totals. Previously completed jobs retain their original results.

Copy [`.env.example`](.env.example) to `.env` to customize the local configuration. Set `RETRY_DELAY_MS` to the delay between attempts in milliseconds. The default is `5000` (5 seconds). Restart the server after changing it.

## Try it in Postman

Import [Job Queue.postman_collection.json](postman/Job%20Queue.postman_collection.json). Run a **Submit** request, then send **Check result and HTTP status**. The collection saves the most recent job ID automatically. Send the check again until the job reaches its final status.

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

## Queue and storage details

Each company data job loads the JSON records into an in-memory SQLite database. Processing uses `COUNT(*)`. The report uses `SUM(revenue - expenses)` for profit and `AVG(annual_salary)` with `GROUP BY department` for department averages. The dashboard report button submits to `POST /reports`, which queues a report and redirects the new tab to its result page.

Express handles the HTTP routes. A worker in the same Node.js process checks for available work every 100 ms and processes one job at a time. It claims a job and increments its attempt count in one SQLite statement. A failed attempt schedules another try after the configured delay if attempts remain. The final attempt leaves the job in `completed` or `failed`.

The built-in Node.js SQLite module saves job state, retry schedules, and idempotency keys in `data/jobs.sqlite`. On restart, an interrupted attempt counts toward the limit. The worker requeues the job if attempts remain and marks it failed otherwise. Run one server instance per database file. Some Node.js versions show an experimental SQLite warning at startup.

Set `PORT` or `JOB_DB_PATH` in the environment or a local `.env` file to override the defaults. The local database and environment files are ignored by Git. The prototype requires no credentials.
