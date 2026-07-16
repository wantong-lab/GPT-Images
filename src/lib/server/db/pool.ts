import { Pool, type PoolConfig } from 'pg';

import { getConfig, type AppConfig } from '../config';

export type DatabasePoolOptions = Omit<PoolConfig, 'connectionString'>;

const DEFAULT_POOL_OPTIONS: DatabasePoolOptions = {
	connectionTimeoutMillis: 5_000,
	idleTimeoutMillis: 30_000,
	max: 10,
	query_timeout: 5_000,
	statement_timeout: 5_000
};

let defaultPool: Pool | undefined;
let defaultPoolConnectionString: string | undefined;

function configuredConnectionString(source: string | AppConfig): string | undefined {
	return typeof source === 'string' ? source : source.databaseUrl;
}

/** Create a pool without ever printing or retaining a database URL in application logs. */
export function createDbPool(
	source: string | AppConfig = getConfig(),
	options: DatabasePoolOptions = {}
): Pool {
	const connectionString = configuredConnectionString(source);
	if (!connectionString) throw new Error('DATABASE_URL is required to create the database pool');

	return new Pool({
		...DEFAULT_POOL_OPTIONS,
		...options,
		connectionString,
		application_name: options.application_name ?? 'image-platform'
	});
}

export function getDbPool(source: string | AppConfig = getConfig()): Pool {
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
