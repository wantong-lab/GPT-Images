import type { Pool, PoolClient } from 'pg';

/** Throws until PostgreSQL can answer and the required application schema exists. */
export async function pingDatabase(pool: Pool | PoolClient): Promise<void> {
	const result = await pool.query<{ ready: boolean }>(
		`SELECT to_regclass('schema_migrations') IS NOT NULL
		        AND to_regclass('image_jobs') IS NOT NULL
		        AND to_regclass('generated_images') IS NOT NULL AS ready`
	);
	if (result.rows[0]?.ready !== true) throw new Error('Database schema is not ready');
}

export async function checkDatabase(pool: Pool | PoolClient): Promise<{ ok: boolean }> {
	try {
		await pingDatabase(pool);
		return { ok: true };
	} catch {
		return { ok: false };
	}
}
