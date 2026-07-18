import { describe, expect, it, vi } from 'vitest';

import {
	ExecutionRepository,
	ExecutionRepositoryError,
	MAX_EXECUTION_ATTEMPTS,
	MAX_RETENTION_DAYS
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

function integrationGateRow(
	overrides: Partial<{
		availability: 'available' | 'unavailable' | 'unknown';
		availability_epoch: string;
		current_revision: string | null;
		generation_service_paused: boolean;
		lifecycle: 'paired' | 'unconfigured';
		worker_url: string | null;
	}> = {}
) {
	return {
		availability: 'available' as const,
		availability_epoch: '7',
		current_revision: '3',
		generation_service_paused: false,
		lifecycle: 'paired' as const,
		worker_url: 'http://new-api-internal:3000',
		...overrides
	};
}

describe('ExecutionRepository', () => {
	it('takes claim locks before reading the database clock and starts a full lease from that time', async () => {
		const database = fakeDatabase((sql, values) => {
			if (sql === 'BEGIN' || sql === 'COMMIT') return {};
			if (sql.includes('SELECT user_id FROM image_jobs')) return { rows: [{ user_id: userId }] };
			if (sql.includes('FROM integration_control AS control')) {
				return { rows: [integrationGateRow()] };
			}
			if (sql.includes('pg_advisory_xact_lock') && values?.includes('image-job-global-claim')) return {};
			if (sql.includes('pg_advisory_xact_lock') && values?.includes('image-job-user:')) return {};
			if (sql.includes('FROM image_jobs j') && sql.includes('FOR UPDATE OF j')) {
				return { rows: [queuedJobRow()] };
			}
			if (sql.includes('FROM app_settings')) {
				return {
					rows: [
						{ key: 'per_user_running_limit', value: 1 },
						{ key: 'worker_concurrency', value: 4 }
					]
				};
			}
			if (sql.includes("count(*) FILTER (WHERE user_id")) {
				return { rows: [{ global_count: '0', user_count: '0' }] };
			}
			if (sql === 'SELECT clock_timestamp() AS current_time') {
				return { rows: [{ current_time: now }] };
			}
			if (sql.startsWith('UPDATE image_jobs') && sql.includes("status = 'processing'")) {
				return { rowCount: 1, rows: [{ lease_expires_at: new Date(now.getTime() + 120_000) }] };
			}
			if (sql.includes('FROM job_input_files')) return { rows: [] };
			throw new Error(`Unexpected SQL: ${sql}`);
		});
		const repository = new ExecutionRepository(database.pool as never);

		await expect(repository.claim({ jobId, leaseDurationMs: 120_000, leaseId })).resolves.toMatchObject({
			job: {
				availabilityEpoch: 7,
				id: jobId,
				integrationRevision: 3,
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
		const integrationLock = sql.findIndex((statement) =>
			statement.includes('FROM integration_control AS control')
		);
		const userLock = calls.findIndex(([, values]) => values?.includes('image-job-user:'));
		const rowLock = sql.findIndex((statement) => statement.includes('FOR UPDATE OF j'));
		const databaseClock = sql.findIndex(
			(statement) => statement === 'SELECT clock_timestamp() AS current_time'
		);
		const processingUpdate = sql.findIndex(
			(statement) => statement.startsWith('UPDATE image_jobs') && statement.includes("status = 'processing'")
		);
		expect(integrationLock).toBeGreaterThan(-1);
		expect(integrationLock).toBeLessThan(globalLock);
		expect(globalLock).toBeLessThan(userLock);
		expect(userLock).toBeLessThan(rowLock);
		expect(rowLock).toBeLessThan(databaseClock);
		expect(databaseClock).toBeLessThan(processingUpdate);
		expect(database.release).toHaveBeenCalledWith(false);
	});

	it('starts a billing lease from the database clock after locking eligible records', async () => {
		const recordId = '55555555-5555-4555-8555-555555555555';
		const requestId = 'img_77777777-7777-4777-8777-777777777777';
		const database = fakeDatabase((sql, values) => {
			if (sql === 'BEGIN' || sql === 'COMMIT') return {};
			if (sql.includes('FROM job_billing_records b') && sql.includes('FOR UPDATE OF b SKIP LOCKED')) {
				expect(values?.[0]).toBeNull();
				return {
					rows: [
						{
							id: recordId,
							job_id: jobId,
							lookup_attempts: 0,
							model: 'gpt-image-1',
							new_api_user_id: '42',
							request_id: requestId,
							token_id: '7'
						}
					]
				};
			}
			if (sql === 'SELECT clock_timestamp() AS current_time') {
				return { rows: [{ current_time: now }] };
			}
			if (sql.startsWith('UPDATE job_billing_records') && sql.includes('lookup_attempts = lookup_attempts + 1')) {
				expect(values?.[2]).toEqual(new Date(now.getTime() + 60_000));
				return { rowCount: 1 };
			}
			throw new Error(`Unexpected SQL: ${sql}`);
		});
		const repository = new ExecutionRepository(database.pool as never);

		await expect(repository.claimBilling({ leaseDurationMs: 60_000, leaseId, limit: 10 })).resolves.toEqual([
			{
				id: recordId,
				jobId,
				lookupAttempts: 1,
				model: 'gpt-image-1',
				newApiUserId: 42,
				requestId,
				tokenId: 7
			}
		]);

		const sql = database.query.mock.calls.map(([statement]) => statement.replace(/\s+/g, ' ').trim());
		const candidateLock = sql.findIndex((statement) => statement.includes('FOR UPDATE OF b SKIP LOCKED'));
		const databaseClock = sql.findIndex(
			(statement) => statement === 'SELECT clock_timestamp() AS current_time'
		);
		const leaseUpdate = sql.findIndex(
			(statement) =>
				statement.startsWith('UPDATE job_billing_records') &&
				statement.includes('lookup_attempts = lookup_attempts + 1')
		);
		expect(candidateLock).toBeGreaterThan(-1);
		expect(candidateLock).toBeLessThan(databaseClock);
		expect(databaseClock).toBeLessThan(leaseUpdate);
	});

	it('uses the PostgreSQL statement clock for production recovery candidate scans', async () => {
		const query = vi.fn(async (sql: string, values?: unknown[]) => {
			expect(sql.replace(/\s+/g, ' ')).toContain(
				'lease_expires_at <= COALESCE($1::timestamptz, statement_timestamp())'
			);
			expect(values?.[0]).toBeNull();
			return { rowCount: 0, rows: [] };
		});
		const repository = new ExecutionRepository({ query } as never);

		await expect(repository.recoverExpired({ limit: 10 })).resolves.toEqual({
			examined: 0,
			failed: 0,
			nextCursor: null,
			recovered: 0,
			skipped: 0
		});
		expect(query).toHaveBeenCalledOnce();
	});

	it('leaves a queued job untouched when generation is paused', async () => {
		const database = fakeDatabase((sql) => {
			if (sql === 'BEGIN' || sql === 'COMMIT') return {};
			if (sql.includes('SELECT user_id FROM image_jobs')) return { rows: [{ user_id: userId }] };
			if (sql.includes('FROM integration_control AS control')) {
				return { rows: [integrationGateRow({ generation_service_paused: true })] };
			}
			if (sql.includes('pg_advisory_xact_lock')) return {};
			if (sql.includes('FROM image_jobs j') && sql.includes('FOR UPDATE OF j')) return { rows: [queuedJobRow()] };
			throw new Error(`Unexpected SQL: ${sql}`);
		});
		const repository = new ExecutionRepository(database.pool as never, { now: () => now });

		await expect(repository.claim({ jobId, leaseDurationMs: 120_000, leaseId })).resolves.toEqual({
			kind: 'paused'
		});
		expect(database.query.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE image_jobs'))).toBe(false);
	});

	it('marks a queued job deferred when the acknowledged Worker URL is missing', async () => {
		const database = fakeDatabase((sql) => {
			if (sql === 'BEGIN' || sql === 'COMMIT') return {};
			if (sql.includes('SELECT user_id FROM image_jobs')) return { rows: [{ user_id: userId }] };
			if (sql.includes('FROM integration_control AS control')) {
				return { rows: [integrationGateRow({ worker_url: null })] };
			}
			if (sql.includes('pg_advisory_xact_lock')) return {};
			if (sql.includes('FROM image_jobs j') && sql.includes('FOR UPDATE OF j')) return { rows: [queuedJobRow()] };
			if (sql.startsWith('UPDATE image_jobs') && sql.includes('deferred_reason')) return { rowCount: 1 };
			throw new Error(`Unexpected SQL: ${sql}`);
		});
		const repository = new ExecutionRepository(database.pool as never, { now: () => now });

		await expect(repository.claim({ jobId, leaseDurationMs: 120_000, leaseId })).resolves.toEqual({
			kind: 'integration_unavailable'
		});
		expect(
			database.query.mock.calls.some(([sql]) => String(sql).includes("deferred_reason = 'integration_unavailable'"))
		).toBe(true);
	});

	it('does not requeue a duplicate start when the job already has an active attempt', async () => {
		const database = fakeDatabase((sql) => {
			if (sql === 'BEGIN' || sql === 'COMMIT') return {};
			if (sql.includes('SELECT user_id FROM image_jobs')) return { rows: [{ user_id: userId }] };
			if (sql.includes('FROM integration_control AS control')) {
				return {
					rows: [integrationGateRow({ availability: 'unavailable', availability_epoch: '8' })]
				};
			}
			if (sql.includes('pg_advisory_xact_lock')) return {};
			if (sql.includes('FROM image_jobs j') && sql.includes('FOR UPDATE OF j')) {
				return {
					rows: [
						{
							...queuedJobRow(),
							lease_expires_at: new Date(now.getTime() + 120_000),
							status: 'processing',
							worker_lease_id: leaseId
						}
					]
				};
			}
			if (sql.includes("FROM job_attempts WHERE job_id") && sql.includes("status = 'started'")) {
				return { rows: [{ active: 1 }] };
			}
			throw new Error(`Unexpected SQL: ${sql}`);
		});
		const repository = new ExecutionRepository(database.pool as never, { now: () => now });

		await expect(
			repository.startAttempt({
				attemptId,
				availabilityEpoch: 7,
				integrationRevision: 3,
				jobId,
				leaseId,
				requestId: 'img_77777777-7777-4777-8777-777777777777'
			})
		).resolves.toEqual({ kind: 'stale' });
		expect(
			database.query.mock.calls.some(([sql]) =>
				String(sql).replace(/\s+/g, ' ').trim().startsWith('UPDATE image_jobs SET status = \'queued\'')
			)
		).toBe(false);
	});

	it.each([
		{
			deferredReason: 'integration_unavailable',
			gate: { availability_epoch: '8' },
			reason: 'integration_unavailable'
		},
		{
			deferredReason: null,
			gate: { generation_service_paused: true },
			reason: 'paused'
		}
	] as const)(
		'requeues an undispatched not-forwarded attempt when its gate is $reason',
		async ({ deferredReason, gate, reason }) => {
			const database = fakeDatabase((sql, values) => {
				if (sql === 'BEGIN' || sql === 'COMMIT') return {};
				if (sql.includes('SELECT user_id FROM image_jobs')) return { rows: [{ user_id: userId }] };
				if (sql.includes('FROM integration_control AS control')) {
					return { rows: [integrationGateRow(gate)] };
				}
				if (sql.includes('pg_advisory_xact_lock')) return {};
				if (sql.includes('FROM image_jobs j') && sql.includes('FOR UPDATE OF j')) {
					return {
						rows: [
							{
								...queuedJobRow(),
								lease_expires_at: new Date(now.getTime() + 120_000),
								status: 'processing',
								worker_lease_id: leaseId
							}
						]
					};
				}
				if (sql.includes('FROM job_attempts') && sql.includes('WHERE id = $1 AND job_id = $2')) {
					return {
						rows: [
							{
								attempt_number: 1,
								availability_epoch: '7',
								id: attemptId,
								integration_revision: '3',
								request_dispatched_at: null,
								request_id: 'img_77777777-7777-4777-8777-777777777777',
								retry_budget_consumed: false,
								status: 'started'
							}
						]
					};
				}
				if (sql.startsWith('UPDATE job_attempts')) return { rowCount: 1 };
				if (sql.startsWith('UPDATE image_jobs') && sql.includes("SET status = 'queued'")) {
					expect(values?.[2]).toBe(deferredReason);
					return { rowCount: 1 };
				}
				throw new Error(`Unexpected SQL: ${sql}`);
			});
			const repository = new ExecutionRepository(database.pool as never, { now: () => now });

			await expect(
				repository.settleNotForwarded({
					attemptId,
					errorCode: 'NEW_API_UNREACHABLE',
					httpStatus: null,
					jobId,
					leaseId
				})
			).resolves.toEqual({ kind: 'deferred', reason });
		}
	);

	it('validates identifiers, request IDs and lease durations before opening a database connection', async () => {
		const connect = vi.fn();
		const repository = new ExecutionRepository({ connect } as never, { now: () => now });

		await expect(repository.claim({ jobId: '../escape', leaseDurationMs: 1, leaseId })).rejects.toBeInstanceOf(
			ExecutionRepositoryError
		);
		await expect(
			repository.startAttempt({
				attemptId,
				availabilityEpoch: 7,
				integrationRevision: 3,
				jobId,
				leaseId,
				requestId: 'short'
			})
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
		expect(MAX_RETENTION_DAYS).toBe(36_500);
	});

	it('rejects retention beyond the application ceiling before terminal settlement writes', async () => {
		let attemptedSettlementWrite = false;
		const database = fakeDatabase((sql) => {
			if (sql === 'BEGIN' || sql === 'ROLLBACK') return {};
			if (sql.includes('SELECT user_id FROM image_jobs')) return { rows: [{ user_id: userId }] };
			if (sql.includes('pg_advisory_xact_lock')) return {};
			if (sql.includes('FROM image_jobs j') && sql.includes('FOR UPDATE OF j')) {
				return {
					rows: [
						{
							...queuedJobRow(),
							lease_expires_at: new Date(now.getTime() + 120_000),
							status: 'processing',
							worker_lease_id: leaseId
						}
					]
				};
			}
			if (sql.includes("FROM job_attempts WHERE job_id") && sql.includes("status = 'started'")) {
				return { rows: [] };
			}
			if (sql.includes('FROM storage_accounts')) {
				return { rows: [{ reserved_bytes: '100', result_bytes: '0', temporary_bytes: '0' }] };
			}
			if (sql.includes('FROM user_storage_quotas')) {
				return { rows: [{ mode: 'unlimited', quota_bytes: null }] };
			}
			if (sql.includes('FROM app_settings')) {
				return {
					rows: [
						{ key: 'default_quota_bytes', value: 5 * 1024 * 1024 * 1024 },
						{ key: 'retention_days', value: MAX_RETENTION_DAYS + 1 }
					]
				};
			}
			if (sql.startsWith('UPDATE') || sql.startsWith('INSERT')) attemptedSettlementWrite = true;
			throw new Error(`Unexpected SQL: ${sql}`);
		});
		const repository = new ExecutionRepository(database.pool as never, { now: () => now });

		await expect(
			repository.settle({
				attempt: null,
				errorCode: 'SAFE_FAILURE',
				errorMessage: 'safe',
				images: [],
				jobId,
				leaseId,
				status: 'failed'
			})
		).rejects.toMatchObject({ code: 'INVARIANT_VIOLATION' });
		expect(attemptedSettlementWrite).toBe(false);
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
