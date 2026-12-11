const taskNames = {
  'sales-report': 'Generate report',
  'send-email': 'Send email',
  'process-data': 'Process data',
};

const statusStyles = {
  queued: { label: 'Queued', color: 'border-console-edge bg-console-raised text-console-muted' },
  running: { label: 'Running', color: 'border-sky-700/50 bg-sky-950/40 text-sky-300' },
  retrying: { label: 'Retrying', color: 'border-amber-700/50 bg-amber-950/40 text-amber-300' },
  completed: { label: 'Completed', color: 'border-emerald-700/50 bg-emerald-950/45 text-console-mint' },
  failed: { label: 'Failed', color: 'border-rose-800/65 bg-rose-950/45 text-rose-300' },
};

const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit',
});
const moneyFormat = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
});

const jobList = document.querySelector('#job-list');
const rowTemplate = document.querySelector('#job-row');
const statusFilter = document.querySelector('#status-filter');
const sectionLinks = document.querySelectorAll('[data-section]');
const reportForm = document.querySelector('#report-form');
const taskAlert = document.querySelector('#task-alert');
const alertMessage = document.querySelector('#task-alert-message');
const alertIcon = document.querySelector('#task-alert-icon');
const pendingProcessJobs = new Set();
const ALERT_DURATION_MS = 3000;
const STATUS_FADE_MS = 200;
const BUTTON_BOUNCE_MS = 240;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

let jobs = [];
let lastJobSnapshot;
let loadingJobs = false;
let alertTimer;

function isActive(job) {
  return job.status !== 'completed' && job.status !== 'failed';
}

function describeResult(job) {
  const result = job.result;
  if (job.type === 'sales-report') {
    if (Array.isArray(result.departments)) {
      return `${result.employeeCount.toLocaleString()} employee records, ${moneyFormat.format(result.totalProfit)} total profit`;
    }
    const total = moneyFormat.format(result.totalInPaise / 100);
    return `${result.orderCount} orders, ${total} total sales`;
  }
  if (Number.isInteger(result.rowsProcessed)) {
    const label = result.rowsProcessed === 1 ? 'row' : 'rows';
    return `${result.rowsProcessed.toLocaleString()} ${label} processed`;
  }
  return `${result.rowsKept} of ${result.rowsRead} rows kept (${result.regions.join(', ')})`;
}

function showAlert(message, kind = 'success') {
  clearTimeout(alertTimer);
  taskAlert.dataset.kind = kind;
  alertIcon.textContent = kind === 'success' ? '✓' : '!';
  alertMessage.textContent = message;
  taskAlert.dataset.visible = 'true';

  alertTimer = setTimeout(() => {
    taskAlert.dataset.visible = 'false';
  }, ALERT_DURATION_MS);
}

function notifyProcessedJobs() {
  for (const job of jobs) {
    if (!pendingProcessJobs.has(job.id) || isActive(job)) continue;

    pendingProcessJobs.delete(job.id);
    if (job.status === 'completed') showAlert(describeResult(job));
  }
}

function updateStatusBadge(badge, status) {
  const previousStatus = badge.dataset.status;
  if (previousStatus === status) return;

  const label = badge.querySelector('[data-status-label]');
  const outgoing = badge.querySelector('[data-status-previous]');
  if (previousStatus) {
    badge.classList.remove(...statusStyles[previousStatus].color.split(' '));
    for (const layer of [label, outgoing]) {
      for (const animation of layer.getAnimations()) animation.cancel();
    }
    if (!reducedMotion.matches) {
      outgoing.textContent = label.textContent;
      outgoing.animate([{ opacity: 1 }, { opacity: 0 }], STATUS_FADE_MS);
      label.animate([{ opacity: 0 }, { opacity: 1 }], STATUS_FADE_MS);
    }
  }

  badge.dataset.status = status;
  label.textContent = statusStyles[status].label;
  badge.classList.add(...statusStyles[status].color.split(' '));
}

function updateJobRow(row, job) {
  const field = (name) => row.querySelector(`[data-field="${name}"]`);
  const updatedAt = new Date(job.updatedAt);

  row.dataset.jobId = job.id;
  field('name').textContent = taskNames[job.type] ?? job.type;
  updateStatusBadge(field('status'), job.status);
  field('attempts').textContent = `${job.attempts} / ${job.maxAttempts} attempts`;
  field('updated').dateTime = job.updatedAt;
  field('updated').textContent = timeFormat.format(updatedAt);
  field('updated').title = updatedAt.toLocaleString();
  field('id').textContent = job.id;

  if (job.lastError) {
    field('error').textContent = `Last error: ${job.lastError}`;
    field('error').hidden = false;
  }
  if (job.result) {
    field('result').textContent = describeResult(job);
    field('result').hidden = false;
  }
  if (job.type === 'sales-report' && Array.isArray(job.result?.departments)) {
    field('report').href = `/report.html?id=${encodeURIComponent(job.id)}`;
    field('report').hidden = false;
  }
  if (job.status === 'retrying') {
    row.dataset.retryAt = job.nextAttemptAt;
    field('retry').hidden = false;
  } else {
    delete row.dataset.retryAt;
    field('retry').hidden = true;
  }
}

function updateRetryLabels() {
  for (const row of jobList.querySelectorAll('[data-retry-at]')) {
    const secondsLeft = Math.max(0, Math.ceil((Date.parse(row.dataset.retryAt) - Date.now()) / 1000));
    const status = row.querySelector('[data-status-label]');
    const retry = row.querySelector('[data-field="retry"]');

    const statusText = secondsLeft ? `Retrying in ${secondsLeft}s` : 'Retrying';
    const retryText = secondsLeft ? `Next attempt in ${secondsLeft}s` : 'Next attempt is due';
    if (status.textContent !== statusText) status.textContent = statusText;
    if (retry.textContent !== retryText) retry.textContent = retryText;
  }
}

function renderJobs() {
  const filter = statusFilter.value;
  const visibleJobs = jobs.filter((job) => (
    filter === 'all' || (filter === 'active' ? isActive(job) : job.status === filter)
  ));

  document.querySelector('#total-count').textContent = jobs.length;
  document.querySelector('#active-count').textContent = jobs.filter(isActive).length;
  document.querySelector('#completed-count').textContent = jobs.filter((job) => job.status === 'completed').length;
  document.querySelector('#failed-count').textContent = jobs.filter((job) => job.status === 'failed').length;

  if (visibleJobs.length === 0) {
    const message = document.createElement('p');
    message.className = 'px-5 py-8 text-center text-sm text-console-muted';
    message.textContent = filter === 'all'
      ? 'No jobs yet. Run a task to see it here.'
      : 'No jobs match this status.';
    jobList.replaceChildren(message);
    return;
  }

  const visibleIds = new Set(visibleJobs.map((job) => job.id));
  const existingRows = new Map();
  for (const row of [...jobList.children]) {
    if (visibleIds.has(row.dataset.jobId)) {
      existingRows.set(row.dataset.jobId, row);
    } else {
      row.remove();
    }
  }

  let nextRow = jobList.firstElementChild;
  for (const job of visibleJobs) {
    const row = existingRows.get(job.id) ?? rowTemplate.content.firstElementChild.cloneNode(true);
    updateJobRow(row, job);
    if (row !== nextRow) jobList.insertBefore(row, nextRow);
    nextRow = row.nextElementSibling;
  }
  updateRetryLabels();
}

async function refreshJobs() {
  if (loadingJobs) return;
  loadingJobs = true;

  try {
    const response = await fetch('/jobs', { cache: 'no-store' });
    if (!response.ok) throw new Error('Could not load jobs.');

    const snapshot = await response.text();
    if (snapshot !== lastJobSnapshot) {
      jobs = JSON.parse(snapshot).jobs;
      lastJobSnapshot = snapshot;
      renderJobs();
    }
    notifyProcessedJobs();
  } catch {
    if (lastJobSnapshot === undefined) {
      jobList.firstElementChild.textContent = 'Could not load jobs. Retrying shortly.';
    }
  } finally {
    loadingJobs = false;
  }
}

function highlightSectionLink() {
  const section = window.location.hash.slice(1) || 'overview';
  for (const link of sectionLinks) {
    if (link.dataset.section === section) {
      link.setAttribute('aria-current', 'location');
    } else {
      link.removeAttribute('aria-current');
    }
  }
}

function bounceButton(button) {
  if (reducedMotion.matches) return;

  button.getAnimations().find((animation) => animation.id === 'task-press')?.cancel();
  const animation = button.animate([
    { transform: 'scale(1)' },
    { transform: 'scale(0.96)', offset: 0.3 },
    { transform: 'scale(1.025)', offset: 0.66 },
    { transform: 'scale(1)' },
  ], { duration: BUTTON_BOUNCE_MS, easing: 'ease-out' });

  animation.id = 'task-press';
  return animation.finished.catch(() => {});
}

async function submitTask(button) {
  bounceButton(button);
  button.disabled = true;
  const { task, scenario } = button.dataset;

  try {
    const response = await fetch('/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: task, scenario }),
    });
    const job = await response.json();
    if (!response.ok) throw new Error(job.error?.message ?? 'Could not submit the task.');

    if (task === 'process-data') pendingProcessJobs.add(job.id);
    statusFilter.value = 'all';
    renderJobs();
    await refreshJobs();
  } catch (error) {
    showAlert(error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

for (const button of document.querySelectorAll('[data-task]')) {
  button.addEventListener('click', () => submitTask(button));
}

reportForm.addEventListener('submit', async (event) => {
  if (reportForm.hasAttribute('aria-busy')) {
    event.preventDefault();
    return;
  }
  if (reducedMotion.matches) return;

  event.preventDefault();
  reportForm.setAttribute('aria-busy', 'true');
  await bounceButton(event.submitter ?? reportForm.querySelector('button'));
  reportForm.removeAttribute('aria-busy');
  reportForm.submit();
});

statusFilter.addEventListener('change', renderJobs);
window.addEventListener('hashchange', highlightSectionLink);
highlightSectionLink();
refreshJobs();
setInterval(refreshJobs, 750);
setInterval(updateRetryLabels, 250);
