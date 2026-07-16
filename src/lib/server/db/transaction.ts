import type { Pool, PoolClient } from 'pg';

/** Run all callback queries on one checked-out client and always release it. */
export async function withTransaction<T>(
	pool: Pool,
	callback: (client: PoolClient) => Promise<T>
): Promise<T> {
	const client = await pool.connect();
	let destroyClient = false;

	try {
		await client.query('BEGIN');
		const result = await callback(client);
		await client.query('COMMIT');
		return result;
	} catch (error) {
		try {
			await client.query('ROLLBACK');
		} catch {
			// A client whose rollback failed may still be in an aborted transaction.
			// Destroy it instead of returning unknown state to the pool.
			destroyClient = true;
		}
		throw error;
	} finally {
		client.release(destroyClient);
	}
}
