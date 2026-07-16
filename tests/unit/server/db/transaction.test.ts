import { describe, expect, it, vi } from 'vitest';

import { withTransaction } from '$lib/server/db/transaction';

function fakeDatabase() {
	const queries: string[] = [];
	const client = {
		query: vi.fn(async (sql: string) => {
			queries.push(sql);
			return { rows: [] };
		}),
		release: vi.fn()
	};
	const pool = { connect: vi.fn(async () => client) };
	return { client, pool, queries };
}

describe('withTransaction', () => {
	it('uses one client for begin, callback queries and commit', async () => {
		const database = fakeDatabase();
		const result = await withTransaction(database.pool as never, async (client) => {
			await client.query('SELECT 1');
			return 'done';
		});

		expect(result).toBe('done');
		expect(database.pool.connect).toHaveBeenCalledOnce();
		expect(database.queries).toEqual(['BEGIN', 'SELECT 1', 'COMMIT']);
		expect(database.client.release).toHaveBeenCalledOnce();
	});

	it('rolls back and releases the same client when callback fails', async () => {
		const database = fakeDatabase();
		await expect(
			withTransaction(database.pool as never, async (client) => {
				await client.query('UPDATE image_jobs SET status = $1', ['failed']);
				throw new Error('expected failure');
			})
		).rejects.toThrow('expected failure');

		expect(database.queries).toEqual(['BEGIN', 'UPDATE image_jobs SET status = $1', 'ROLLBACK']);
		expect(database.client.release).toHaveBeenCalledWith(false);
	});

	it('destroys a client when rollback fails while preserving the original error', async () => {
		const original = new Error('original callback failure');
		const client = {
			query: vi.fn(async (sql: string) => {
				if (sql === 'ROLLBACK') throw new Error('rollback connection failure');
				return { rows: [] };
			}),
			release: vi.fn()
		};
		const pool = { connect: vi.fn(async () => client) };

		await expect(
			withTransaction(pool as never, async () => {
				throw original;
			})
		).rejects.toBe(original);
		expect(client.release).toHaveBeenCalledWith(true);
	});
});
