import { existsSync } from 'node:fs';

if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

/** Built from its parts, so the bot and docker-compose.yml share one set of values. */
export function databaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const user = encodeURIComponent(env.POSTGRES_USERNAME ?? '');
  const password = encodeURIComponent(env.POSTGRES_PASSWORD ?? '');
  const host = env.POSTGRES_HOST || '127.0.0.1';
  const port = env.POSTGRES_PORT || '5432';
  return `postgresql://${user}:${password}@${host}:${port}/${env.POSTGRES_DBNAME ?? ''}`;
}
