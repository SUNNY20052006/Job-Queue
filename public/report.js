const jobId = new URLSearchParams(window.location.search).get('id');
const statusMessage = document.querySelector('#report-status');
const content = document.querySelector('#report-content');
const rowTemplate = document.querySelector('#department-row');
const count = new Intl.NumberFormat('en-IN');
const money = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 0,
});

function renderReport(report) {
  document.querySelector('#total-profit').textContent = money.format(report.totalProfit);
  document.querySelector('#total-revenue').textContent = money.format(report.totalRevenue);
  document.querySelector('#total-expenses').textContent = money.format(report.totalExpenses);
  document.querySelector('#employee-count').textContent = count.format(report.employeeCount);
  document.querySelector('#company-headcount').textContent = count.format(report.employeeCount);
  document.querySelector('#company-average').textContent = report.averageSalary === null
    ? '—'
    : money.format(report.averageSalary);
  document.querySelector('#company-profit').textContent = money.format(report.totalProfit);

  const rows = report.departments.map((department) => {
    const row = rowTemplate.content.firstElementChild.cloneNode(true);
    row.cells[0].textContent = department.department;
    row.cells[1].textContent = count.format(department.employeeCount);
    row.cells[2].textContent = money.format(department.averageSalary);
    row.cells[3].textContent = money.format(department.profit);
    return row;
  });
  document.querySelector('#departments').replaceChildren(...rows);
  content.hidden = false;
}

async function loadReport() {
  try {
    const response = await fetch(`/jobs/${encodeURIComponent(jobId)}/result`, { cache: 'no-store' });
    const job = await response.json();
    if (job.type === 'sales-report' && (response.status === 202 || response.status === 503)) {
      statusMessage.textContent = job.status === 'retrying' ? 'Waiting to retry…' : 'Generating report…';
      setTimeout(loadReport, 500);
      return;
    }
    if (!response.ok) {
      statusMessage.textContent = job.lastError ?? job.error?.message ?? 'Could not generate the report.';
      return;
    }
    if (!Array.isArray(job.result?.departments)) {
      statusMessage.textContent = 'This job does not have a company report.';
      return;
    }

    renderReport(job.result);
    const completedAt = new Date(job.updatedAt).toLocaleString();
    statusMessage.textContent = `Generated ${completedAt}`;
  } catch {
    statusMessage.textContent = 'Could not load the report. Refresh this tab to try again.';
  }
}

if (jobId) {
  loadReport();
} else {
  statusMessage.textContent = 'Generate a report from the job dashboard to view it here.';
}
