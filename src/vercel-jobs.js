import { fileURLToPath } from 'node:url';
import { send } from '@vercel/queue';
import { Pool } from 'pg';
import { createPostgresJobStore } from './postgres-job-store.js';

const jobTopic = 'background-jobs';
let store;

export function getVercelJobStore() {
  if (store) return store;

  const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set DATABASE_URL or POSTGRES_URL to a Postgres connection string.');
  const connection = new URL(connectionString);
  if (connection.hostname.endsWith('.pooler.supabase.com')) {
    connection.searchParams.set('sslmode', 'verify-full');
    if (!connection.searchParams.has('sslrootcert')) {
      const certificate = fileURLToPath(new URL('./supabase-ca.crt', import.meta.url));
      connection.searchParams.set('sslrootcert', certificate);
    }
  }

  const pool = new Pool({
    connectionString: connection.toString(), max: 5, idleTimeoutMillis: 5_000, connectionTimeoutMillis: 10_000,
  });
  pool.on('error', (error) => console.error('Idle Postgres connection failed:', error));

  store = createPostgresJobStore(
    pool,
    (id) => send(jobTopic, { id }, { idempotencyKey: id }),
  );
  return store;
}
