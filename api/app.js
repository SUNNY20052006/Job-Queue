import { createApp } from '../src/app.js';
import { getVercelJobStore } from '../src/vercel-jobs.js';

let app;

export default function handler(request, response) {
  app ??= createApp(getVercelJobStore(), { serveDashboard: false });
  return app(request, response);
}
