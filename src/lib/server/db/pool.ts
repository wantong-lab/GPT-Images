import { Pool, type PoolConfig } from 'pg';

import type { AppConfig } from '../config';
import { createLogger, serializeError } from '../logger';

export type DatabasePoolOptions = Omit<PoolConfig, 'connectionString'>;

const DEFAULT_POOL_OPTIONS: DatabasePoolOptions = {
	connectionTimeoutMillis: 5_000,
	idleTimeoutMillis: 30_000,
	max: 10,
	query_timeout: 5_000,
	statement_timeout: 5_000
};

const logger = createLogger();

let defaultPool: Pool | undefined;
let defaultPoolConnectionString: string | undefined;

function configuredConnectionString(source: string | AppConfig): string | undefined {
	return typeof source === 'string' ? source : source.databaseUrl;
}

/** Create a pool without ever printing or retaining a database URL in application logs. */
export function createDbPool(
	source: string | AppConfig,
	options: DatabasePoolOptions = {}
): Pool {
	const connectionString = configuredConnectionString(source);
	if (!connectionString) throw new Error('DATABASE_URL is required to create the database pool');

	const pool = new Pool({
		...DEFAULT_POOL_OPTIONS,
		...options,
		connectionString,
		application_name: options.application_name ?? 'image-platform'
	});
	pool.on('error', (error) => {
		logger.warn(
			{
				component: 'image-postgres',
				error: serializeError(error),
				event: 'postgres.pool_error'
			},
			'PostgreSQL pool reported an idle client error'
		);
	});
	return pool;
}

export function getDbPool(source: string | AppConfig): Pool {
	const connectionString = configuredConnectionString(source);
	if (!connectionString) throw new Error('DATABASE_URL is required to create the database pool');
	if (defaultPool && connectionString !== defaultPoolConnectionString) {
		throw new Error('The default database pool is already bound to another connection string');
	}
	if (!defaultPool) {
		defaultPool = createDbPool(connectionString);
		defaultPoolConnectionString = connectionString;
	}
	return defaultPool;
}

export async function closeDbPool(pool?: Pool): Promise<void> {
	const target = pool ?? defaultPool;
	if (!target) return;

	await target.end();
	if (target === defaultPool) {
		defaultPool = undefined;
		defaultPoolConnectionString = undefined;
	}
}
