import { processCompanyData } from './company-data.js';
import { generateReport } from './report.js';

export class SimulatedJobError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function sendDemoEmail() {
  throw new SimulatedJobError('SIMULATED_EMAIL_FAILURE');
}

const tasks = new Map([
  ['sales-report', {
    scenarios: ['success', 'fail-once', 'always-fail'],
    run(job) {
      if (job.scenario === 'always-fail' || (job.scenario === 'fail-once' && job.attempts === 1)) {
        throw new SimulatedJobError('SIMULATED_REPORT_FAILURE');
      }
      return generateReport();
    },
  }],
  ['send-email', {
    scenarios: ['always-fail'],
    run: sendDemoEmail,
  }],
  ['process-data', {
    scenarios: ['fail-once'],
    run(job) {
      if (job.attempts === 1) {
        throw new SimulatedJobError('SIMULATED_DATA_FAILURE');
      }
      return processCompanyData();
    },
  }],
]);

export function supportsTask(type, scenario) {
  return tasks.get(type)?.scenarios.includes(scenario) ?? false;
}

export function runTask(job) {
  return tasks.get(job.type).run(job);
}
