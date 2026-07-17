import { describe, expect, it, vi } from 'vitest';

import {
	ExecutionRepository,
	ExecutionRepositoryError,
	MAX_EXECUTION_ATTEMPTS
} from '$lib/server/jobs/execution-repository';

const jobId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const leaseId = '33333333-3333-4333-8333-333333333333';
const attemptId = '44444444-4444-4444-8444-444444444444';
const now = new Date('2026-07-17T12:00:00.000Z');

interface QueryResult {
	rowCount?: number;
	rows?: unknown[];
}

function fakeDatabase(handler: (sql: string, values: unknown[] | undefined) => QueryResult) {
	const query = vi.fn(async (sql: string, values?: unknown[]) => {
		const result = handler(sql.replace(/\s+/g, ' ').trim(), values);
		return { rowCount: result.rowCount ?? result.rows?.length ?? 0, rows: result.rows ?? [] };
	});
	const release = vi.fn();
	return {
		client: { query, release },
		pool: { connect: vi.fn(async () => ({ query, release })) },
		query,
		release
	};
}

function queuedJobRow() {
	return {
		attempt_count: 0,
		cancel_requested_at: null,
		id: jobId,
		mode: 'generation',
		model: 'gpt-image-1',
		new_api_user_id: '42',
		params: { output_format: 'png' },
		prompt: 'draw a lighthouse',
		requested_outputs: 1,
		reservation_bytes: '100',
		status: 'queued',
		token_id: '7',
		user_id: userId,
		worker_lease_id: null
	};
}

describe('ExecutionRepository', () => {
	it('takes the global claim lock before the user lock and conditionally claims one queued job', async () => {
		const database = fakeDatabase((sql, values) => {
			if (sql === 'BEGIN' || sql === 'COMMIT') return {};
			if (sql.includes('SELECT user_id FROM image_jobs')) return { rows: [{ user_id: userId }] };
			if (sql.includes('pg_advisory_xact_lock') && values?.includes('image-job-global-claim')) return {};
			if (sql.includes('pg_advisory_xact_lock') && values?.includes('image-job-user:')) return {};
			if (sql.includes('FROM image_jobs j') && sql.includes('FOR UPDATE OF j')) {
				return { rows: [queuedJobRow()] };
			}
			if (sql.includes('FROM app_settings')) {
				return {
					rows: [
						{ key: 'generation_service_paused', value: false },
						{ key: 'new_api_internal_url', value: 'http://new-api-internal:3000' },
						{ key: 'per_user_running_limit', value: 1 },
						{ key: 'worker_concurrency', value: 4 }
					]
				};
			}
			if (sql.includes("count(*) FILTER (WHERE user_id")) {
				return { rows: [{ global_count: '0', user_count: '0' }] };
			}
			if (sql.startsWith('UPDATE image_jobs') && sql.includes("status = 'processing'")) {
				return { rowCount: 1, rows: [{ lease_expires_at: new Date(now.getTime() + 120_000) }] };
			}
			if (sql.includes('FROM job_input_files')) return { rows: [] };
			throw new Error(`Unexpected SQL: ${sql}`);
		});
		const repository = new ExecutionRepository(database.pool as never, { now: () => now });

		await expect(repository.claim({ jobId, leaseDurationMs: 120_000, leaseId })).resolves.toMatchObject({
			job: {
				id: jobId,
				newApiInternalUrl: 'http://new-api-internal:3000',
				newApiUserId: 42,
				status: 'processing',
				tokenId: 7
			},
			kind: 'claimed',
			leaseId
		});

		const calls = database.query.mock.calls;
		const sql = calls.map(([statement]) => statement.replace(/\s+/g, ' ').trim());
		const globalLock = calls.findIndex(([, values]) => values?.includes('image-job-global-claim'));
		const userLock = calls.findIndex(([, values]) => values?.includes('image-job-user:'));
		const rowLock = sql.findIndex((statement) => statement.includes('FOR UPDATE OF j'));
		expect(globalLock).toBeGreaterThan(-1);
		expect(globalLock).toBeLessThan(userLock);
		expect(userLock).toBeLessThan(rowLock);
		expect(database.release).toHaveBeenCalledWith(false);
	});

	it('leaves a queued job untouched when generation is paused', async () => {
		const database = fakeDatabase((sql) => {
			if (sql === 'BEGIN' || sql === 'COMMIT') return {};
			if (sql.includes('SELECT user_id FROM image_jobs')) return { rows: [{ user_id: userId }] };
			if (sql.includes('pg_advisory_xact_lock')) return {};
			if (sql.includes('FROM image_jobs j') && sql.includes('FOR UPDATE OF j')) return { rows: [queuedJobRow()] };
			if (sql.includes('FROM app_settings')) {
				return {
					rows: [
						{ key: 'generation_service_paused', value: true },
						{ key: 'new_api_internal_url', value: 'http://new-api-internal:3000' },
						{ key: 'per_user_running_limit', value: 1 },
						{ key: 'worker_concurrency', value: 4 }
					]
				};
			}
			throw new Error(`Unexpected SQL: ${sql}`);
		});
		const repository = new ExecutionRepository(database.pool as never, { now: () => now });

		await expect(repository.claim({ jobId, leaseDurationMs: 120_000, leaseId })).resolves.toEqual({
			kind: 'paused'
		});
		expect(database.query.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE image_jobs'))).toBe(false);
	});

	it('keeps a queued job untouched when the managed New API internal URL is missing', async () => {
		const database = fakeDatabase((sql) => {
			if (sql === 'BEGIN' || sql === 'COMMIT') return {};
			if (sql.includes('SELECT user_id FROM image_jobs')) return { rows: [{ user_id: userId }] };
			if (sql.includes('pg_advisory_xact_lock')) return {};
			if (sql.includes('FROM image_jobs j') && sql.includes('FOR UPDATE OF j')) return { rows: [queuedJobRow()] };
			if (sql.includes('FROM app_settings')) {
				return {
					rows: [
						{ key: 'generation_service_paused', value: false },
						{ key: 'new_api_internal_url', value: null },
						{ key: 'per_user_running_limit', value: 1 },
						{ key: 'worker_concurrency', value: 4 }
					]
				};
			}
			throw new Error(`Unexpected SQL: ${sql}`);
		});
		const repository = new ExecutionRepository(database.pool as never, { now: () => now });

		await expect(repository.claim({ jobId, leaseDurationMs: 120_000, leaseId })).resolves.toEqual({
			kind: 'paused'
		});
		expect(database.query.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE image_jobs'))).toBe(false);
	});

	it('validates identifiers, request IDs and lease durations before opening a database connection', async () => {
		const connect = vi.fn();
		const repository = new ExecutionRepository({ connect } as never, { now: () => now });

		await expect(repository.claim({ jobId: '../escape', leaseDurationMs: 1, leaseId })).rejects.toBeInstanceOf(
			ExecutionRepositoryError
		);
		await expect(
			repository.startAttempt({ attemptId, jobId, leaseId, requestId: 'short' })
		).rejects.toBeInstanceOf(ExecutionRepositoryError);
		await expect(
			repository.retryNotForwarded({
				attemptId,
				errorCode: null as never,
				httpStatus: null,
				jobId,
				leaseId,
				nextAttempt: {
					attemptId: '55555555-5555-4555-8555-555555555555',
					requestId: 'img_77777777-7777-4777-8777-777777777777'
				}
			})
		).rejects.toBeInstanceOf(ExecutionRepositoryError);
		await expect(
			repository.recoverExpired({
				after: { id: '../escape', leaseExpiresAt: 'not-a-timestamp' },
				limit: 10
			})
		).rejects.toMatchObject({ code: 'INVALID_INPUT' });
		expect(connect).not.toHaveBeenCalled();
	});

	it('destroys the connection and reports an unknown outcome when COMMIT fails', async () => {
		const database = fakeDatabase((sql) => {
			if (sql === 'BEGIN') return {};
			if (sql.includes('SELECT user_id FROM image_jobs')) return { rows: [] };
			if (sql === 'COMMIT') throw new Error('connection closed during commit');
			throw new Error(`Unexpected SQL: ${sql}`);
		});
		const repository = new ExecutionRepository(database.pool as never, { now: () => now });

		await expect(repository.claim({ jobId, leaseId })).rejects.toMatchObject({
			code: 'COMMIT_OUTCOME_UNKNOWN'
		});
		expect(database.release).toHaveBeenCalledWith(true);
	});

	it('exposes the fixed domain attempt ceiling independently of BullMQ attempts', () => {
		expect(MAX_EXECUTION_ATTEMPTS).toBe(3);
	});

	it('rejects a null billing model when a completed request has a non-zero amount', async () => {
		const connect = vi.fn();
		const repository = new ExecutionRepository({ connect } as never, { now: () => now });

		await expect(
			repository.completeBilling({
				consumeQuota: 1,
				leaseId,
				model: null,
				recordId: attemptId,
				refundQuota: 0,
				status: 'found'
			})
		).rejects.toBeInstanceOf(ExecutionRepositoryError);
		expect(connect).not.toHaveBeenCalled();
	});

	it('rejects a success settlement with missing or duplicate output positions before touching PostgreSQL', async () => {
		const connect = vi.fn();
		const repository = new ExecutionRepository({ connect } as never, { now: () => now });
		const image = {
			height: 1,
			id: '66666666-6666-4666-8666-666666666666',
			mimeType: 'image/png' as const,
			position: 0,
			sha256: Buffer.alloc(32),
			sizeBytes: 10,
			storageKey: `users/${userId}/${jobId}/66666666-6666-4666-8666-666666666666.png`,
			width: 1
		};

		await expect(
			repository.settle({
				attempt: { errorCode: null, httpStatus: 200, id: attemptId, status: 'succeeded' },
				errorCode: null,
				errorMessage: null,
				images: [image, { ...image }],
				jobId,
				leaseId,
				status: 'succeeded'
			})
		).rejects.toBeInstanceOf(ExecutionRepositoryError);
		expect(connect).not.toHaveBeenCalled();
	});
});
