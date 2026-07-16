import type { Pool, PoolClient } from 'pg';

export const DEFAULT_QUEUED_JOB_SCAN_LIMIT = 100;
export const MAX_QUEUED_JOB_SCAN_LIMIT = 1_000;

export interface QueuedImageJobCursor {
	createdAt: Date;
	id: string;
}

export interface QueuedImageJobRow extends QueuedImageJobCursor {}

function validateLimit(limit: number): number {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_QUEUED_JOB_SCAN_LIMIT) {
		throw new RangeError(`Queued job scan limit must be between 1 and ${MAX_QUEUED_JOB_SCAN_LIMIT}`);
	}
	return limit;
}

/** Return one keyset page of PostgreSQL-authoritative queued jobs. */
export async function listQueuedImageJobs(
	database: Pool | PoolClient,
	limit = DEFAULT_QUEUED_JOB_SCAN_LIMIT,
	after?: QueuedImageJobCursor
): Promise<QueuedImageJobRow[]> {
	const result = await database.query<{ id: string; created_at: Date }>(
		`SELECT id, created_at
		 FROM image_jobs
		 WHERE status = 'queued'
		   AND ($2::timestamptz IS NULL OR (created_at, id) > ($2::timestamptz, $3::uuid))
		 ORDER BY created_at ASC, id ASC
		 LIMIT $1`,
		[validateLimit(limit), after?.createdAt ?? null, after?.id ?? null]
	);
	return result.rows.map((row) => ({ id: row.id, createdAt: row.created_at }));
}

export async function listQueuedImageJobIds(
	database: Pool | PoolClient,
	limit = DEFAULT_QUEUED_JOB_SCAN_LIMIT
): Promise<string[]> {
	return (await listQueuedImageJobs(database, limit)).map((row) => row.id);
}
