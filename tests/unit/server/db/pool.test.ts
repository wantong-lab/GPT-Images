import { afterEach, describe, expect, it } from 'vitest';

import { closeDbPool, createDbPool, getDbPool } from '$lib/server/db/pool';

describe('database pool', () => {
	let pool: ReturnType<typeof createDbPool> | undefined;

	afterEach(async () => {
		if (pool) await closeDbPool(pool);
		pool = undefined;
	});

	it('attaches an error listener to every pool', () => {
		pool = createDbPool('postgresql://localhost/image_platform');
		expect(pool.listenerCount('error')).toBeGreaterThan(0);
	});

	it('requires an explicit connection string when configuration has none', () => {
		expect(() => createDbPool({} as never)).toThrow('DATABASE_URL is required');
	});

	it('applies bounded defaults without connecting or exposing credentials', () => {
		pool = createDbPool('postgresql://localhost/image_platform');

		expect(pool.options.max).toBe(10);
		expect(pool.options.connectionTimeoutMillis).toBe(5_000);
		expect(pool.options.idleTimeoutMillis).toBe(30_000);
		expect(pool.options.query_timeout).toBe(5_000);
		expect(pool.options.statement_timeout).toBe(5_000);
		expect(pool.options.application_name).toBe('image-platform');
	});

	it('allows safe pool tuning for a worker process', () => {
		pool = createDbPool('postgresql://localhost/image_platform', {
			max: 4,
			application_name: 'image-worker'
		});

		expect(pool.options.max).toBe(4);
		expect(pool.options.application_name).toBe('image-worker');
	});

	it('binds the default pool to one explicit connection string', () => {
		pool = getDbPool('postgresql://localhost/image_platform');

		expect(getDbPool('postgresql://localhost/image_platform')).toBe(pool);
		expect(() => getDbPool('postgresql://localhost/other')).toThrow('already bound');
	});
});
