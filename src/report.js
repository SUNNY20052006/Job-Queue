import { readFile } from 'node:fs/promises';

export const REPORT_TYPE = 'sales-report';
export const SCENARIOS = ['success', 'fail-once', 'always-fail'];

export class SimulatedReportError extends Error {}

export async function generateReport(job) {
  if (job.scenario === 'always-fail' || (job.scenario === 'fail-once' && job.attempts === 1)) {
    throw new SimulatedReportError('Simulated report generation failure.');
  }

  const orders = JSON.parse(await readFile(new URL('./sample-orders.json', import.meta.url), 'utf8'));
  return {
    orderCount: orders.length,
    totalInPaise: orders.reduce((total, order) => total + order.totalInPaise, 0),
    currency: 'INR',
  };
}
