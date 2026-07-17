import { resolve } from 'node:path';

import type { Pool } from 'pg';

import { getConfig } from '../src/lib/server/config.js';
import { closeDbPool, createDbPool, runMigrations } from '../src/lib/server/db/index.js';

let pool: Pool | undefined;

try {
	pool = createDbPool(getConfig());
	const result = await runMigrations(pool, { migrationsDir: resolve(process.cwd(), 'migrations') });
	console.info(`Database migrations complete: applied=${result.applied.length}, skipped=${result.skipped}`);
} catch {
	// Do not print connection strings or driver details, which may contain credentials.
	console.error('Database migrations failed. Check the database service and migration SQL.');
	process.exitCode = 1;
} finally {
	if (pool) await closeDbPool(pool);
}
