import { readFile } from 'node:fs/promises';

export const REPORT_TYPE = 'sales-report';
export const SCENARIOS = ['success', 'fail-once', 'always-fail'];

const sampleOrdersFile = new URL('./sample-orders.json', import.meta.url);

export class SimulatedReportError extends Error {}

export async function generateReport(job) {
  const failsOnFirstAttempt = job.scenario === 'fail-once' && job.attempts === 1;
  if (job.scenario === 'always-fail' || failsOnFirstAttempt) {
    throw new SimulatedReportError();
  }

  const orders = JSON.parse(await readFile(sampleOrdersFile, 'utf8'));
  const totalInPaise = orders.reduce((total, order) => total + order.totalInPaise, 0);

  return {
    orderCount: orders.length,
    totalInPaise,
    currency: 'INR',
  };
}
