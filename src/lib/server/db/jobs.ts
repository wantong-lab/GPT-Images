import type { Pool, PoolClient } from 'pg';

export const DEFAULT_QUEUED_JOB_SCAN_LIMIT = 100;
export const MAX_QUEUED_JOB_SCAN_LIMIT = 1_000;

export interface QueuedImageJobCursor {
	createdAtCursor: string;
	id: string;
}

export type QueuedImageJobRow = QueuedImageJobCursor;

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
	const result = await database.query<{ created_cursor: unknown; id: string }>(
		`SELECT id,
		        to_char(
		          created_at AT TIME ZONE 'UTC',
		          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
		        ) AS created_cursor
		 FROM image_jobs
		 WHERE status = 'queued'
		   AND ($2::timestamptz IS NULL OR (created_at, id) > ($2::timestamptz, $3::uuid))
		 ORDER BY created_at ASC, id ASC
		 LIMIT $1`,
		[validateLimit(limit), after?.createdAtCursor ?? null, after?.id ?? null]
	);
	return result.rows.map((row) => {
		if (
			typeof row.created_cursor !== 'string' ||
			!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(row.created_cursor)
		) {
			throw new Error('PostgreSQL returned an invalid queued job cursor');
		}
		return { createdAtCursor: row.created_cursor, id: row.id };
	});
}

export async function listQueuedImageJobIds(
	database: Pool | PoolClient,
	limit = DEFAULT_QUEUED_JOB_SCAN_LIMIT
): Promise<string[]> {
	return (await listQueuedImageJobs(database, limit)).map((row) => row.id);
}
