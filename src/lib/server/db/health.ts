import type { Pool } from 'pg';

/** Throws when PostgreSQL cannot complete a minimal round-trip. */
export async function pingDatabase(pool: Pool): Promise<void> {
	await pool.query('SELECT 1');
}

export async function checkDatabase(pool: Pool): Promise<{ ok: boolean }> {
	try {
		await pingDatabase(pool);
		return { ok: true };
	} catch {
		return { ok: false };
	}
}
