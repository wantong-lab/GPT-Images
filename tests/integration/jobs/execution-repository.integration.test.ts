import { randomUUID } from 'node:crypto';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';

import { closeDbPool, createDbPool, runMigrations } from '$lib/server/db';
import { CleanupRepository } from '$lib/server/jobs/cleanup-repository';
import {
	ExecutionRepository,
	type ClaimedExecutionJob,
	type GeneratedImageSettlement
} from '$lib/server/jobs/execution-repository';
import { HistoryRepository } from '$lib/server/jobs/history-repository';
import {
	setTestIntegrationAvailable,
	TEST_AVAILABILITY_EPOCH,
	TEST_INTEGRATION_REVISION
} from './integration-gate-fixture';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const now = new Date('2026-07-17T12:00:00.000Z');
const model = 'execution-integration-model';
let nextNewApiUserId = BigInt(Date.now()) * 1_000n;
let clockNow = new Date(now);

function externalUserId(): string {
	nextNewApiUserId += 1n;
	return nextNewApiUserId.toString();
}

function imageRequestId(): string {
	return `img_${randomUUID()}`;
}

describe('image job execution repository', () => {
	it('requires TEST_DATABASE_URL; execution integration tests never silently skip', () => {
		if (!testDatabaseUrl) {
			throw new Error('TEST_DATABASE_URL is required for execution repository integration tests');
		}
	});

	if (!testDatabaseUrl) return;

	let pool: Pool;
	let repository: ExecutionRepository;
	let originalSettings: Map<string, unknown>;
	const users = new Set<string>();
	let currentUsers: string[] = [];

	async function setting(key: string, value: unknown): Promise<void> {
		await pool.query('UPDATE app_settings SET value = $2::jsonb WHERE key = $1', [key, JSON.stringify(value)]);
	}

	async function createUser(quotaBytes?: number): Promise<string> {
		const userId = randomUUID();
		await pool.query(
			`INSERT INTO user_profiles
			 (id, new_api_user_id, username, role, status, last_verified_at)
			 VALUES ($1, $2, $3, 1, 1, $4)`,
			[userId, externalUserId(), `execution-${userId}`, now]
		);
		await pool.query('INSERT INTO storage_accounts (user_id) VALUES ($1)', [userId]);
		if (quotaBytes !== undefined) {
			await pool.query(
				`INSERT INTO user_storage_quotas (user_id, mode, quota_bytes)
				 VALUES ($1, 'fixed', $2)`,
				[userId, quotaBytes]
			);
		}
		users.add(userId);
		currentUsers.push(userId);
		return userId;
	}

	async function cleanupUsers(ids: readonly string[]): Promise<void> {
		if (ids.length === 0) return;
		await pool.query(
			'DELETE FROM job_billing_records WHERE job_id IN (SELECT id FROM image_jobs WHERE user_id = ANY($1::uuid[]))',
			[ids]
		);
		await pool.query('DELETE FROM generated_images WHERE user_id = ANY($1::uuid[])', [ids]);
		await pool.query(
			'DELETE FROM job_attempts WHERE job_id IN (SELECT id FROM image_jobs WHERE user_id = ANY($1::uuid[]))',
			[ids]
		);
		await pool.query('DELETE FROM job_input_files WHERE user_id = ANY($1::uuid[])', [ids]);
		await pool.query('DELETE FROM image_jobs WHERE user_id = ANY($1::uuid[])', [ids]);
		await pool.query('DELETE FROM user_storage_quotas WHERE user_id = ANY($1::uuid[])', [ids]);
		await pool.query('DELETE FROM storage_accounts WHERE user_id = ANY($1::uuid[])', [ids]);
		await pool.query('DELETE FROM user_profiles WHERE id = ANY($1::uuid[])', [ids]);
		for (const id of ids) users.delete(id);
	}

	async function createJob(
		userId: string,
		options: { inputBytes?: number; reservationBytes?: number; requestedOutputs?: number } = {}
	): Promise<string> {
		const jobId = randomUUID();
		const reservationBytes = options.reservationBytes ?? 100;
		const inputBytes = options.inputBytes ?? 25;
		await pool.query(
			`INSERT INTO image_jobs
			 (id, user_id, token_id, mode, status, prompt, model, params, requested_outputs,
			  reservation_bytes, idempotency_key, request_fingerprint, created_at, updated_at)
			 VALUES ($1, $2, 7, 'generation', 'queued', 'draw safely', $3, $4::jsonb, $5,
			         $6, $7, $8, $9, $9)`,
			[
				jobId,
				userId,
				model,
				JSON.stringify({ output_format: 'png' }),
				options.requestedOutputs ?? 1,
				reservationBytes,
				randomUUID(),
				Buffer.alloc(32, 1),
				now
			]
		);
		if (inputBytes > 0) {
			const fileId = randomUUID();
			await pool.query(
				`INSERT INTO job_input_files
				 (id, job_id, user_id, kind, position, storage_key, original_name, mime_type,
				  size_bytes, width, height, sha256, created_at, updated_at)
				 VALUES ($1, $2, $3, 'reference', 0, $4, 'reference.png', 'image/png',
				         $5, 1, 1, $6, $7, $7)`,
				[
					fileId,
					jobId,
					userId,
					`users/${userId}/${jobId}/${fileId}.png`,
					inputBytes,
					Buffer.alloc(32, 2),
					now
				]
			);
		}
		await pool.query(
			`UPDATE storage_accounts
			 SET temporary_bytes = temporary_bytes + $2, reserved_bytes = reserved_bytes + $3
			 WHERE user_id = $1`,
			[userId, inputBytes, reservationBytes]
		);
		return jobId;
	}

	async function claim(jobId: string, leaseId = randomUUID()) {
		return repository.claim({ jobId, leaseDurationMs: 120_000, leaseId });
	}

	async function claimedJob(jobId: string, leaseId = randomUUID()): Promise<ClaimedExecutionJob> {
		const result = await claim(jobId, leaseId);
		expect(result.kind).toBe('claimed');
		return (result as Extract<typeof result, { kind: 'claimed' }>).job;
	}

	async function start(job: ClaimedExecutionJob) {
		const attemptId = randomUUID();
		const requestId = imageRequestId();
		const result = await repository.startAttempt({
			attemptId,
			availabilityEpoch: job.availabilityEpoch,
			integrationRevision: job.integrationRevision,
			jobId: job.id,
			leaseId: job.leaseId,
			requestId
		});
		expect(result).toMatchObject({ attemptNumber: 1, kind: 'started', requestId });
		return { attemptId, requestId };
	}

	function output(userId: string, jobId: string, sizeBytes: number): GeneratedImageSettlement {
		const id = randomUUID();
		return {
			height: 2,
			id,
			mimeType: 'image/png',
			position: 0,
			sha256: Buffer.alloc(32, 3),
			sizeBytes,
			storageKey: `users/${userId}/${jobId}/${id}.png`,
			width: 2
		};
	}

	beforeAll(async () => {
		pool = createDbPool(testDatabaseUrl, { max: 12 });
		await runMigrations(pool, { migrationsDir: 'migrations' });
		const rows = await pool.query<{ key: string; value: unknown }>(
			`SELECT key, value FROM app_settings
			 WHERE key IN ('generation_service_paused', 'new_api_internal_url', 'per_user_running_limit',
			               'retention_days', 'worker_concurrency')`
		);
		originalSettings = new Map(rows.rows.map((row) => [row.key, row.value]));
		repository = new ExecutionRepository(pool, { now: () => new Date(clockNow) });
	});

	beforeEach(async () => {
		clockNow = new Date(now);
		currentUsers = [];
		await setting('generation_service_paused', false);
		await setting('new_api_internal_url', 'http://new-api-internal:3000');
		await setting('per_user_running_limit', 1);
		await setting('retention_days', 0);
		await setting('worker_concurrency', 4);
		await setTestIntegrationAvailable(pool);
	});

	afterEach(async () => {
		await cleanupUsers(currentUsers);
	});

	afterAll(async () => {
		if (!pool) return;
		await cleanupUsers([...users]);
		for (const [key, value] of originalSettings) await setting(key, value);
		await closeDbPool(pool);
	});

	it('allows only one concurrent claim for the same queued job and fences stale leases', async () => {
		const userId = await createUser();
		const jobId = await createJob(userId);
		const firstLease = randomUUID();
		const secondLease = randomUUID();

		const results = await Promise.all([claim(jobId, firstLease), claim(jobId, secondLease)]);
		expect(results.filter((result) => result.kind === 'claimed')).toHaveLength(1);
		expect(results.filter((result) => result.kind === 'not_queued')).toHaveLength(1);
		const winner = results.find((result): result is Extract<typeof result, { kind: 'claimed' }> => result.kind === 'claimed')!;

		await expect(
			repository.startAttempt({
				attemptId: randomUUID(),
				availabilityEpoch: winner.job.availabilityEpoch,
				integrationRevision: winner.job.integrationRevision,
				jobId,
				leaseId: winner.leaseId === firstLease ? secondLease : firstLease,
				requestId: imageRequestId()
			})
		).resolves.toEqual({ kind: 'stale' });
		await expect(repository.heartbeat({ jobId, leaseDurationMs: 120_000, leaseId: winner.leaseId })).resolves.toBe(true);
	});

	it('leaves a queued job deferred with no attempt when integration closes before claim', async () => {
		const userId = await createUser();
		const jobId = await createJob(userId);
		await pool.query(
			`UPDATE integration_control
			 SET availability = 'unavailable', availability_epoch = availability_epoch + 1
			 WHERE singleton = true`
		);

		await expect(claim(jobId)).resolves.toEqual({ kind: 'integration_unavailable' });
		const state = await pool.query<{
			attempt_count: number;
			attempt_rows: string;
			deferred_reason: string | null;
			status: string;
		}>(
			`SELECT j.status, j.deferred_reason, j.attempt_count,
			        count(a.id)::text AS attempt_rows
			 FROM image_jobs AS j
			 LEFT JOIN job_attempts AS a ON a.job_id = j.id
			 WHERE j.id = $1
			 GROUP BY j.id`,
			[jobId]
		);
		expect(state.rows[0]).toEqual({
			attempt_count: 0,
			attempt_rows: '0',
			deferred_reason: 'integration_unavailable',
			status: 'queued'
		});
	});

	it('requeues without creating an attempt when the gate closes after claim', async () => {
		const userId = await createUser();
		const jobId = await createJob(userId);
		const job = await claimedJob(jobId);
		await pool.query(
			`UPDATE integration_control
			 SET availability = 'unavailable', availability_epoch = availability_epoch + 1
			 WHERE singleton = true`
		);

		await expect(
			repository.startAttempt({
				attemptId: randomUUID(),
				availabilityEpoch: job.availabilityEpoch,
				integrationRevision: job.integrationRevision,
				jobId,
				leaseId: job.leaseId,
				requestId: imageRequestId()
			})
		).resolves.toEqual({ kind: 'integration_unavailable' });
		const state = await pool.query<{
			attempt_count: number;
			attempt_rows: string;
			deferred_reason: string | null;
			status: string;
		}>(
			`SELECT j.status, j.deferred_reason, j.attempt_count,
			        count(a.id)::text AS attempt_rows
			 FROM image_jobs AS j
			 LEFT JOIN job_attempts AS a ON a.job_id = j.id
			 WHERE j.id = $1
			 GROUP BY j.id`,
			[jobId]
		);
		expect(state.rows[0]).toEqual({
			attempt_count: 0,
			attempt_rows: '0',
			deferred_reason: 'integration_unavailable',
			status: 'queued'
		});
	});

	it('closes a provisional attempt without budget and resumes on a later audit attempt', async () => {
		const userId = await createUser();
		const jobId = await createJob(userId);
		const job = await claimedJob(jobId);
		const first = await start(job);
		await pool.query(
			`UPDATE integration_control
			 SET availability = 'unavailable', availability_epoch = availability_epoch + 1
			 WHERE singleton = true`
		);

		await expect(
			repository.markDispatched({ attemptId: first.attemptId, jobId, leaseId: job.leaseId })
		).resolves.toEqual({ kind: 'integration_unavailable' });
		let state = await pool.query<{
			attempt_count: number;
			attempt_number: number;
			deferred_reason: string | null;
			request_dispatched_at: Date | null;
			retry_budget_consumed: boolean;
			status: string;
		}>(
			`SELECT j.status, j.deferred_reason, j.attempt_count,
			        a.attempt_number, a.retry_budget_consumed, a.request_dispatched_at
			 FROM image_jobs AS j
			 JOIN job_attempts AS a ON a.job_id = j.id
			 WHERE j.id = $1`,
			[jobId]
		);
		expect(state.rows[0]).toEqual({
			attempt_count: 0,
			attempt_number: 1,
			deferred_reason: 'integration_unavailable',
			request_dispatched_at: null,
			retry_budget_consumed: false,
			status: 'queued'
		});

		await setTestIntegrationAvailable(pool);
		const resumed = await claimedJob(jobId);
		const secondAttemptId = randomUUID();
		const secondRequestId = imageRequestId();
		await expect(
			repository.startAttempt({
				attemptId: secondAttemptId,
				availabilityEpoch: resumed.availabilityEpoch,
				integrationRevision: resumed.integrationRevision,
				jobId,
				leaseId: resumed.leaseId,
				requestId: secondRequestId
			})
		).resolves.toMatchObject({ attemptNumber: 2, kind: 'started' });
		await expect(
			repository.markDispatched({ attemptId: secondAttemptId, jobId, leaseId: resumed.leaseId })
		).resolves.toEqual({ kind: 'dispatched' });

		state = await pool.query(
			`SELECT j.status, j.deferred_reason, j.attempt_count,
			        a.attempt_number, a.retry_budget_consumed, a.request_dispatched_at
			 FROM image_jobs AS j
			 JOIN job_attempts AS a ON a.job_id = j.id
			 WHERE j.id = $1 AND a.id = $2`,
			[jobId, secondAttemptId]
		);
		expect(state.rows[0]).toMatchObject({
			attempt_count: 1,
			attempt_number: 2,
			deferred_reason: null,
			retry_budget_consumed: true,
			status: 'processing'
		});
		expect(state.rows[0]?.request_dispatched_at).toBeInstanceOf(Date);
		expect(resumed.integrationRevision).toBe(TEST_INTEGRATION_REVISION);
		expect(resumed.availabilityEpoch).toBe(TEST_AVAILABILITY_EPOCH);
	});

	it('refuses every execution mutation after the PostgreSQL lease expires', async () => {
		const userId = await createUser();
		const jobId = await createJob(userId);
		const job = await claimedJob(jobId);
		const attempt = await start(job);
		clockNow = new Date(now.getTime() + 120_001);

		expect(await repository.heartbeat({ jobId, leaseDurationMs: 120_000, leaseId: job.leaseId })).toBe(false);
		expect(
			await repository.markDispatched({ attemptId: attempt.attemptId, jobId, leaseId: job.leaseId })
		).toEqual({ kind: 'stale' });
		expect(
			await repository.retryNotForwarded({
				attemptId: attempt.attemptId,
				errorCode: 'CONNECT_FAILED',
				httpStatus: null,
				jobId,
				leaseId: job.leaseId,
				nextAttempt: { attemptId: randomUUID(), requestId: imageRequestId() }
			})
		).toEqual({ kind: 'stale' });
		expect(
			await repository.settle({
				attempt: { errorCode: 'LEASE_EXPIRED', httpStatus: null, id: attempt.attemptId, status: 'failed' },
				errorCode: 'LEASE_EXPIRED',
				errorMessage: 'safe',
				images: [],
				jobId,
				leaseId: job.leaseId,
				status: 'failed'
			})
		).toEqual({ kind: 'stale' });
	});

	it(
		'uses the post-lock database clock for claim, heartbeat and dispatch lease fences',
		async () => {
			const userId = await createUser();
			const jobId = await createJob(userId);
			const leaseId = randomUUID();
			const liveRepository = new ExecutionRepository(pool);
			const guard = await pool.connect();
			let transactionOpen = false;
			let heartbeatPromise: Promise<boolean> | undefined;
			let dispatchPromise: ReturnType<ExecutionRepository['markDispatched']> | undefined;

			try {
				await guard.query('BEGIN');
				transactionOpen = true;
				await guard.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
					'image-job-global-claim'
				]);
				const claimPromise = liveRepository.claim({ jobId, leaseDurationMs: 1_000, leaseId });
				await new Promise((resolve) => setTimeout(resolve, 1_100));
				await guard.query('COMMIT');
				transactionOpen = false;

				const claimResult = await claimPromise;
				expect(claimResult.kind).toBe('claimed');
				const job = (claimResult as Extract<typeof claimResult, { kind: 'claimed' }>).job;
				const activeAfterClaim = await pool.query<{ active: boolean }>(
					'SELECT lease_expires_at > clock_timestamp() AS active FROM image_jobs WHERE id = $1',
					[jobId]
				);
				expect(activeAfterClaim.rows[0]?.active).toBe(true);

				const attemptId = randomUUID();
				const requestId = imageRequestId();
				await expect(
					liveRepository.startAttempt({
						attemptId,
						availabilityEpoch: job.availabilityEpoch,
						integrationRevision: job.integrationRevision,
						jobId,
						leaseId: job.leaseId,
						requestId
					})
				).resolves.toMatchObject({ kind: 'started', requestId });

				await guard.query('BEGIN');
				transactionOpen = true;
				await guard.query(
					`SELECT pg_advisory_xact_lock(
					   hashtextextended($2 || $1::uuid::text, 0)
					 )`,
					[userId, 'image-job-user:']
				);
				heartbeatPromise = liveRepository.heartbeat({
					jobId,
					leaseDurationMs: 120_000,
					leaseId: job.leaseId
				});
				dispatchPromise = liveRepository.markDispatched({
					attemptId,
					jobId,
					leaseId: job.leaseId
				});

				let expired = false;
				for (let observation = 0; observation < 100; observation += 1) {
					const state = await pool.query<{ expired: boolean }>(
						'SELECT lease_expires_at <= clock_timestamp() AS expired FROM image_jobs WHERE id = $1',
						[jobId]
					);
					expired = state.rows[0]?.expired === true;
					if (expired) break;
					await new Promise((resolve) => setTimeout(resolve, 25));
				}
				expect(expired).toBe(true);

				await guard.query('COMMIT');
				transactionOpen = false;
				await expect(heartbeatPromise).resolves.toBe(false);
				await expect(dispatchPromise).resolves.toEqual({ kind: 'stale' });

				const unchanged = await pool.query<{
					active: boolean;
					request_dispatched_at: Date | null;
				}>(
					`SELECT j.lease_expires_at > clock_timestamp() AS active, a.request_dispatched_at
					 FROM image_jobs j
					 JOIN job_attempts a ON a.job_id = j.id
					 WHERE j.id = $1 AND a.id = $2`,
					[jobId, attemptId]
				);
				expect(unchanged.rows[0]).toEqual({ active: false, request_dispatched_at: null });
			} finally {
				if (transactionOpen) await guard.query('ROLLBACK');
				guard.release();
				await Promise.allSettled(
					[heartbeatPromise, dispatchPromise].filter(
						(value): value is Promise<boolean> => value !== undefined
					)
				);
			}
		},
		15_000
	);

	it('enforces PostgreSQL global and per-user running limits across concurrent claimers', async () => {
		await setting('worker_concurrency', 1);
		const firstUser = await createUser();
		const secondUser = await createUser();
		const firstJob = await createJob(firstUser);
		const secondJob = await createJob(secondUser);

		const global = await Promise.all([claim(firstJob), claim(secondJob)]);
		expect(global.filter((result) => result.kind === 'claimed')).toHaveLength(1);
		expect(global.filter((result) => result.kind === 'global_limit')).toHaveLength(1);

		await setting('worker_concurrency', 4);
		const sameUser = await createUser();
		const sameUserJobs = [await createJob(sameUser), await createJob(sameUser)];
		const perUser = await Promise.all(sameUserJobs.map((id) => claim(id)));
		expect(perUser.filter((result) => result.kind === 'claimed')).toHaveLength(1);
		expect(perUser.filter((result) => result.kind === 'user_limit')).toHaveLength(1);
	});

	it('creates at most three domain attempts and atomically fails after safe retries are exhausted', async () => {
		const userId = await createUser();
		const jobId = await createJob(userId);
		const job = await claimedJob(jobId);
		let current: { attemptId: string; requestId: string } = await start(job);

		for (let attemptNumber = 1; attemptNumber <= 3; attemptNumber += 1) {
			await expect(
				repository.markDispatched({ attemptId: current.attemptId, jobId, leaseId: job.leaseId })
			).resolves.toEqual({ kind: 'dispatched' });
			const result = await repository.retryNotForwarded({
				attemptId: current.attemptId,
				errorCode: 'UPSTREAM_NOT_FORWARDED',
				httpStatus: 503,
				jobId,
				leaseDurationMs: 120_000,
				leaseId: job.leaseId,
				nextAttempt: { attemptId: randomUUID(), requestId: imageRequestId() }
			});
			if (attemptNumber < 3) {
				expect(result.kind).toBe('retried');
				current = {
					attemptId: (result as Extract<typeof result, { kind: 'retried' }>).attempt.id,
					requestId: (result as Extract<typeof result, { kind: 'retried' }>).attempt.requestId
				};
			} else {
				expect(result).toEqual({ kind: 'exhausted' });
			}
		}

		const attempts = await pool.query<{ attempt_number: number; status: string }>(
			'SELECT attempt_number, status FROM job_attempts WHERE job_id = $1 ORDER BY attempt_number',
			[jobId]
		);
		expect(attempts.rows).toEqual([
			{ attempt_number: 1, status: 'not_forwarded' },
			{ attempt_number: 2, status: 'not_forwarded' },
			{ attempt_number: 3, status: 'not_forwarded' }
		]);
		const state = await pool.query<{ reservation_bytes: string; status: string }>(
			'SELECT reservation_bytes::text, status FROM image_jobs WHERE id = $1',
			[jobId]
		);
		expect(state.rows[0]).toEqual({ reservation_bytes: '0', status: 'failed' });
	});

	it('makes a committed processing cancellation win every retry and settlement boundary', async () => {
		const history = new HistoryRepository(pool, () => new Date(clockNow));

		const retryUser = await createUser();
		const retryJobId = await createJob(retryUser);
		const retryJob = await claimedJob(retryJobId);
		const retryAttempt = await start(retryJob);
		await expect(history.cancel(retryJobId, retryUser)).resolves.toMatchObject({ kind: 'requested' });
		await expect(
			repository.retryNotForwarded({
				attemptId: retryAttempt.attemptId,
				errorCode: 'UPSTREAM_NOT_FORWARDED',
				httpStatus: 503,
				jobId: retryJobId,
				leaseDurationMs: 120_000,
				leaseId: retryJob.leaseId,
				nextAttempt: { attemptId: randomUUID(), requestId: imageRequestId() }
			})
		).resolves.toEqual({ kind: 'cancelled' });

		const notForwardedUser = await createUser();
		const notForwardedJobId = await createJob(notForwardedUser);
		const notForwardedJob = await claimedJob(notForwardedJobId);
		const notForwardedAttempt = await start(notForwardedJob);
		await expect(history.cancel(notForwardedJobId, notForwardedUser)).resolves.toMatchObject({
			kind: 'requested'
		});
		await expect(
			repository.settleNotForwarded({
				attemptId: notForwardedAttempt.attemptId,
				errorCode: 'NEW_API_UNREACHABLE',
				httpStatus: null,
				jobId: notForwardedJobId,
				leaseId: notForwardedJob.leaseId
			})
		).resolves.toEqual({ kind: 'settled', status: 'cancelled' });

		const dispatchedUser = await createUser();
		const dispatchedJobId = await createJob(dispatchedUser);
		const dispatchedJob = await claimedJob(dispatchedJobId);
		const dispatchedAttempt = await start(dispatchedJob);
		expect(
			await repository.markDispatched({
				attemptId: dispatchedAttempt.attemptId,
				jobId: dispatchedJobId,
				leaseId: dispatchedJob.leaseId
			})
		).toEqual({ kind: 'dispatched' });
		await expect(history.cancel(dispatchedJobId, dispatchedUser)).resolves.toMatchObject({
			kind: 'requested'
		});
		await expect(
			repository.settle({
				attempt: {
					errorCode: 'UPSTREAM_OUTCOME_UNCERTAIN',
					httpStatus: 503,
					id: dispatchedAttempt.attemptId,
					status: 'uncertain'
				},
				errorCode: 'UPSTREAM_OUTCOME_UNCERTAIN',
				errorMessage: 'safe',
				images: [],
				jobId: dispatchedJobId,
				leaseId: dispatchedJob.leaseId,
				status: 'uncertain'
			})
		).resolves.toEqual({ kind: 'settled', status: 'cancelled' });

		const states = await pool.query<{
			attempt_count: string;
			job_id: string;
			reservation_bytes: string;
			reserved_bytes: string;
			status: string;
		}>(
			`SELECT j.id AS job_id, j.status, j.reservation_bytes::text,
			        s.reserved_bytes::text,
			        (SELECT count(*)::text FROM job_attempts a WHERE a.job_id = j.id) AS attempt_count
			 FROM image_jobs j JOIN storage_accounts s ON s.user_id = j.user_id
			 WHERE j.id = ANY($1::uuid[]) ORDER BY j.id`,
			[[retryJobId, notForwardedJobId, dispatchedJobId]]
		);
		expect(states.rows).toHaveLength(3);
		for (const state of states.rows) {
			expect(state).toMatchObject({
				attempt_count: '1',
				reservation_bytes: '0',
				reserved_bytes: '0',
				status: 'cancelled'
			});
		}
		const billing = await pool.query<{ request_id: string }>(
			'SELECT request_id FROM job_billing_records WHERE job_id = $1',
			[dispatchedJobId]
		);
		expect(billing.rows).toEqual([{ request_id: dispatchedAttempt.requestId }]);
	});

	it('recovers every processing cancellation boundary without inventing billing evidence', async () => {
		const history = new HistoryRepository(pool, () => new Date(clockNow));
		const beforeAttemptUser = await createUser();
		const beforeAttemptJobId = await createJob(beforeAttemptUser);
		await claimedJob(beforeAttemptJobId);
		await expect(history.cancel(beforeAttemptJobId, beforeAttemptUser)).resolves.toMatchObject({
			kind: 'requested'
		});

		const beforeDispatchUser = await createUser();
		const beforeDispatchJobId = await createJob(beforeDispatchUser);
		const beforeDispatchJob = await claimedJob(beforeDispatchJobId);
		const beforeDispatchAttempt = await start(beforeDispatchJob);
		await expect(history.cancel(beforeDispatchJobId, beforeDispatchUser)).resolves.toMatchObject({
			kind: 'requested'
		});

		const afterDispatchUser = await createUser();
		const afterDispatchJobId = await createJob(afterDispatchUser);
		const afterDispatchJob = await claimedJob(afterDispatchJobId);
		const afterDispatchAttempt = await start(afterDispatchJob);
		await expect(
			repository.markDispatched({
				attemptId: afterDispatchAttempt.attemptId,
				jobId: afterDispatchJobId,
				leaseId: afterDispatchJob.leaseId
			})
		).resolves.toEqual({ kind: 'dispatched' });
		await expect(history.cancel(afterDispatchJobId, afterDispatchUser)).resolves.toMatchObject({
			kind: 'requested'
		});

		clockNow = new Date(now.getTime() + 120_001);
		await expect(repository.recoverExpired({ limit: 10 })).resolves.toMatchObject({
			failed: 0,
			recovered: 3
		});

		const jobIds = [beforeAttemptJobId, beforeDispatchJobId, afterDispatchJobId];
		const jobs = await pool.query<{
			id: string;
			reservation_bytes: string;
			status: string;
		}>(
			`SELECT id, status, reservation_bytes::text
			 FROM image_jobs WHERE id = ANY($1::uuid[])`,
			[jobIds]
		);
		expect(jobs.rows).toHaveLength(3);
		for (const job of jobs.rows) {
			expect(job).toMatchObject({ reservation_bytes: '0', status: 'cancelled' });
		}

		const accounts = await pool.query<{ reserved_bytes: string }>(
			`SELECT reserved_bytes::text
			 FROM storage_accounts WHERE user_id = ANY($1::uuid[])`,
			[[beforeAttemptUser, beforeDispatchUser, afterDispatchUser]]
		);
		expect(accounts.rows).toHaveLength(3);
		expect(accounts.rows.every((row) => row.reserved_bytes === '0')).toBe(true);

		const attempts = await pool.query<{ id: string; status: string }>(
			`SELECT id, status FROM job_attempts WHERE job_id = ANY($1::uuid[])`,
			[jobIds]
		);
		expect(new Map(attempts.rows.map((row) => [row.id, row.status]))).toEqual(
			new Map([
				[beforeDispatchAttempt.attemptId, 'not_forwarded'],
				[afterDispatchAttempt.attemptId, 'uncertain']
			])
		);

		const billing = await pool.query<{ job_id: string; request_id: string }>(
			`SELECT job_id, request_id FROM job_billing_records
			 WHERE job_id = ANY($1::uuid[])`,
			[jobIds]
		);
		expect(billing.rows).toEqual([
			{ job_id: afterDispatchJobId, request_id: afterDispatchAttempt.requestId }
		]);

		const inputs = await pool.query<{ expires_at: Date }>(
			`SELECT expires_at FROM job_input_files WHERE job_id = ANY($1::uuid[])`,
			[jobIds]
		);
		expect(inputs.rows).toHaveLength(3);
		for (const input of inputs.rows) {
			expect(input.expires_at).toEqual(new Date(clockNow.getTime() + 86_400_000));
		}
	});

	it('atomically clears a local dispatch fence without creating false billing work', async () => {
		const userId = await createUser();
		const jobId = await createJob(userId);
		const job = await claimedJob(jobId);
		const attempt = await start(job);
		expect(
			await repository.markDispatched({ attemptId: attempt.attemptId, jobId, leaseId: job.leaseId })
		).toEqual({ kind: 'dispatched' });

		await expect(
			repository.settleNotForwarded({
				attemptId: attempt.attemptId,
				errorCode: 'NEW_API_UNREACHABLE',
				httpStatus: null,
				jobId,
				leaseId: job.leaseId
			})
		).resolves.toEqual({ kind: 'settled', status: 'failed' });

		const state = await pool.query<{
			attempt_status: string;
			job_status: string;
			request_dispatched_at: Date | null;
			reserved_bytes: string;
		}>(
			`SELECT a.status AS attempt_status, a.request_dispatched_at,
			        j.status AS job_status, s.reserved_bytes::text
			 FROM job_attempts a
			 JOIN image_jobs j ON j.id = a.job_id
			 JOIN storage_accounts s ON s.user_id = j.user_id
			 WHERE a.id = $1`,
			[attempt.attemptId]
		);
		expect(state.rows[0]).toEqual({
			attempt_status: 'not_forwarded',
			job_status: 'failed',
			request_dispatched_at: null,
			reserved_bytes: '0'
		});
		const billing = await pool.query('SELECT 1 FROM job_billing_records WHERE attempt_id = $1', [
			attempt.attemptId
		]);
		expect(billing.rowCount).toBe(0);
	});

	it('settles validated outputs, quota, input TTL, attempt and pending billing in one transaction', async () => {
		await setting('retention_days', 2);
		const userId = await createUser(150);
		const jobId = await createJob(userId, { reservationBytes: 100 });
		const job = await claimedJob(jobId);
		const attempt = await start(job);
		expect(
			await repository.markDispatched({ attemptId: attempt.attemptId, jobId, leaseId: job.leaseId })
		).toEqual({ kind: 'dispatched' });

		const image = output(userId, jobId, 200);
		await expect(
			repository.settle({
				attempt: { errorCode: null, httpStatus: 200, id: attempt.attemptId, status: 'succeeded' },
				errorCode: null,
				errorMessage: null,
				images: [image],
				jobId,
				leaseId: job.leaseId,
				status: 'succeeded'
			})
		).resolves.toEqual({ kind: 'settled', status: 'succeeded' });

		const state = await pool.query<{
			over_quota: boolean;
			reservation_bytes: string;
			reserved_bytes: string;
			result_bytes: string;
			status: string;
		}>(
			`SELECT j.status, j.reservation_bytes::text, a.reserved_bytes::text,
			        a.result_bytes::text, a.over_quota
			 FROM image_jobs j JOIN storage_accounts a ON a.user_id = j.user_id
			 WHERE j.id = $1`,
			[jobId]
		);
		expect(state.rows[0]).toEqual({
			over_quota: true,
			reservation_bytes: '0',
			reserved_bytes: '0',
			result_bytes: '200',
			status: 'succeeded'
		});
		const input = await pool.query<{ expires_at: Date }>('SELECT expires_at FROM job_input_files WHERE job_id = $1', [jobId]);
		expect(input.rows[0]?.expires_at.toISOString()).toBe('2026-07-18T12:00:00.000Z');
		const billing = await pool.query<{ request_id: string; status: string }>(
			'SELECT request_id, status FROM job_billing_records WHERE job_id = $1',
			[jobId]
		);
		expect(billing.rows).toEqual([{ request_id: attempt.requestId, status: 'pending' }]);
		const generated = await pool.query<{ expires_at: Date }>(
			'SELECT expires_at FROM generated_images WHERE job_id = $1',
			[jobId]
		);
		expect(generated.rows[0]?.expires_at.toISOString()).toBe('2026-07-19T12:00:00.000Z');
	});

	it('keeps settled outputs permanently when retention_days is zero', async () => {
		await setting('retention_days', 0);
		const userId = await createUser();
		const jobId = await createJob(userId, { inputBytes: 0 });
		const job = await claimedJob(jobId);
		const attempt = await start(job);
		expect(
			await repository.markDispatched({
				attemptId: attempt.attemptId,
				jobId,
				leaseId: job.leaseId
			})
		).toEqual({ kind: 'dispatched' });

		const image = output(userId, jobId, 10);
		await expect(
			repository.settle({
				attempt: {
					errorCode: null,
					httpStatus: 200,
					id: attempt.attemptId,
					status: 'succeeded'
				},
				errorCode: null,
				errorMessage: null,
				images: [image],
				jobId,
				leaseId: job.leaseId,
				status: 'succeeded'
			})
		).resolves.toEqual({ kind: 'settled', status: 'succeeded' });

		const settled = await pool.query<{ delete_state: string; expires_at: Date | null }>(
			'SELECT delete_state, expires_at FROM generated_images WHERE id = $1',
			[image.id]
		);
		expect(settled.rows[0]).toEqual({ delete_state: 'active', expires_at: null });

		clockNow = new Date('2126-07-17T12:00:00.000Z');
		const cleanup = new CleanupRepository(pool, () => new Date(clockNow));
		await expect(cleanup.scheduleDue(10)).resolves.toEqual({ inputs: 0, results: 0 });
		const retained = await pool.query<{ delete_state: string; expires_at: Date | null }>(
			'SELECT delete_state, expires_at FROM generated_images WHERE id = $1',
			[image.id]
		);
		expect(retained.rows[0]).toEqual({ delete_state: 'active', expires_at: null });
	});

	it.each(['failed', 'uncertain', 'cancelled'] as const)(
		'atomically settles %s and releases reservation exactly once',
		async (status) => {
			const userId = await createUser();
			const jobId = await createJob(userId);
			const job = await claimedJob(jobId);
			const attempt = await start(job);
			await repository.markDispatched({ attemptId: attempt.attemptId, jobId, leaseId: job.leaseId });
			const attemptStatus = status === 'uncertain' || status === 'cancelled' ? 'uncertain' : 'failed';

			const input = {
				attempt: { errorCode: 'EXECUTION_TEST', httpStatus: 503, id: attempt.attemptId, status: attemptStatus },
				errorCode: status === 'cancelled' ? null : 'EXECUTION_TEST',
				errorMessage: status === 'cancelled' ? null : 'safe failure',
				images: [],
				jobId,
				leaseId: job.leaseId,
				status
			} as const;
			expect(await repository.settle(input)).toEqual({ kind: 'settled', status });
			expect(await repository.settle(input)).toEqual({ kind: 'already_terminal', status });
			const account = await pool.query<{ reserved_bytes: string }>(
				'SELECT reserved_bytes::text FROM storage_accounts WHERE user_id = $1',
				[userId]
			);
			expect(account.rows[0]?.reserved_bytes).toBe('0');
		}
	);

	it('recovers only expired processing leases and preserves billing evidence', async () => {
		const expiredUser = await createUser();
		const freshUser = await createUser();
		const expiredJob = await createJob(expiredUser);
		const freshJob = await createJob(freshUser);
		const expired = await claimedJob(expiredJob);
		const fresh = await claimedJob(freshJob);
		const attempt = await start(expired);
		await repository.markDispatched({ attemptId: attempt.attemptId, jobId: expiredJob, leaseId: expired.leaseId });
		await repository.heartbeat({ jobId: freshJob, leaseDurationMs: 300_000, leaseId: fresh.leaseId });
		clockNow = new Date(now.getTime() + 120_001);

		await expect(repository.recoverExpired({ limit: 10 })).resolves.toMatchObject({ recovered: 1 });
		const states = await pool.query<{ id: string; status: string }>(
			'SELECT id, status FROM image_jobs WHERE id = ANY($1::uuid[]) ORDER BY id',
			[[expiredJob, freshJob]]
		);
		expect(new Map(states.rows.map((row) => [row.id, row.status]))).toEqual(
			new Map([
				[expiredJob, 'uncertain'],
				[freshJob, 'processing']
			])
		);
		const billing = await pool.query<{ status: string }>('SELECT status FROM job_billing_records WHERE job_id = $1', [expiredJob]);
		expect(billing.rows).toEqual([{ status: 'pending' }]);
	});

	it('continues after a page made entirely of persistent recovery failures', async () => {
		const failedUser = await createUser();
		const healthyUser = await createUser();
		const failedJob = await createJob(failedUser);
		const healthyJob = await createJob(healthyUser);
		await claimedJob(failedJob);
		await claimedJob(healthyJob);
		await pool.query(
			"UPDATE image_jobs SET lease_expires_at = $2::timestamptz + interval '1 microsecond' WHERE id = $1",
			[failedJob, new Date(now.getTime() + 10_000)]
		);
		await pool.query('UPDATE image_jobs SET lease_expires_at = $2 WHERE id = $1', [
			healthyJob,
			new Date(now.getTime() + 20_000)
		]);
		await pool.query('UPDATE storage_accounts SET reserved_bytes = 0 WHERE user_id = $1', [
			failedUser
		]);
		await pool.query('UPDATE image_jobs SET reservation_bytes = 100 WHERE id = $1', [failedJob]);
		clockNow = new Date(now.getTime() + 30_000);

		const first = await repository.recoverExpired({ limit: 1 });
		expect(first).toMatchObject({ examined: 1, failed: 1, recovered: 0 });
		expect(first.nextCursor?.leaseExpiresAt).toBe('2026-07-17T12:00:10.000001Z');
		const second = await repository.recoverExpired({ after: first.nextCursor!, limit: 1 });
		expect(second).toMatchObject({ examined: 1, failed: 0, recovered: 1 });

		const states = await pool.query<{ id: string; status: string }>(
			'SELECT id, status FROM image_jobs WHERE id = ANY($1::uuid[])',
			[[failedJob, healthyJob]]
		);
		expect(new Map(states.rows.map((row) => [row.id, row.status]))).toEqual(
				new Map([
					[failedJob, 'processing'],
					[healthyJob, 'queued']
				])
			);
	});

	it(
		'starts billing leases after lock waits and rejects completion or deferral after blocked expiry',
		async () => {
			const userId = await createUser();
			const jobId = await createJob(userId);
			const job = await claimedJob(jobId);
			const attempt = await start(job);
			await repository.markDispatched({ attemptId: attempt.attemptId, jobId, leaseId: job.leaseId });
			await repository.settle({
				attempt: { errorCode: 'UPSTREAM_FAILURE', httpStatus: 503, id: attempt.attemptId, status: 'failed' },
				errorCode: 'UPSTREAM_FAILURE',
				errorMessage: 'safe failure',
				images: [],
				jobId,
				leaseId: job.leaseId,
				status: 'failed'
			});
			const billing = await pool.query<{ id: string }>(
				'SELECT id FROM job_billing_records WHERE job_id = $1',
				[jobId]
			);
			const recordId = billing.rows[0]!.id;
			await pool.query(
				"UPDATE job_billing_records SET next_lookup_at = clock_timestamp() - interval '1 second' WHERE id = $1",
				[recordId]
			);

			const liveRepository = new ExecutionRepository(pool);
			const billingLease = randomUUID();
			const guard = await pool.connect();
			const pending: Promise<unknown>[] = [];
			let transactionOpen = false;

			try {
				await guard.query('BEGIN');
				transactionOpen = true;
				await guard.query('LOCK TABLE job_billing_records IN ACCESS EXCLUSIVE MODE');
				const claimPromise = liveRepository.claimBilling({
					leaseDurationMs: 1_000,
					leaseId: billingLease,
					limit: 10
				});
				pending.push(claimPromise);

				let claimBlocked = false;
				for (let observation = 0; observation < 100; observation += 1) {
					const lock = await pool.query<{ waiting: boolean }>(
						`SELECT EXISTS (
						   SELECT 1
						   FROM pg_locks waiting
						   JOIN pg_class relation ON relation.oid = waiting.relation
						   WHERE relation.relname = 'job_billing_records'
						     AND NOT waiting.granted
						 ) AS waiting`
					);
					claimBlocked = lock.rows[0]?.waiting === true;
					if (claimBlocked) break;
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
				expect(claimBlocked).toBe(true);
				await new Promise((resolve) => setTimeout(resolve, 1_100));
				await guard.query('COMMIT');
				transactionOpen = false;

				await expect(claimPromise).resolves.toMatchObject([{ id: recordId, lookupAttempts: 1 }]);
				const activeAfterClaim = await pool.query<{ active: boolean }>(
					'SELECT lookup_lease_expires_at > clock_timestamp() AS active FROM job_billing_records WHERE id = $1',
					[recordId]
				);
				expect(activeAfterClaim.rows[0]?.active).toBe(true);

				await guard.query('BEGIN');
				transactionOpen = true;
				await guard.query('SELECT id FROM job_billing_records WHERE id = $1 FOR UPDATE', [recordId]);
				const completePromise = liveRepository.completeBilling({
					consumeQuota: 120,
					leaseId: billingLease,
					model,
					recordId,
					refundQuota: 20,
					status: 'found'
				});
				const deferPromise = liveRepository.deferBilling({
					leaseId: billingLease,
					nextLookupDelayMs: 60_000,
					recordId
				});
				const notFoundPromise = liveRepository.completeBilling({
					leaseId: billingLease,
					nextLookupDelayMs: 60_000,
					recordId,
					status: 'not_found'
				});
				pending.push(completePromise, deferPromise, notFoundPromise);

				let expired = false;
				for (let observation = 0; observation < 100; observation += 1) {
					const state = await pool.query<{ expired: boolean }>(
						'SELECT lookup_lease_expires_at <= clock_timestamp() AS expired FROM job_billing_records WHERE id = $1',
						[recordId]
					);
					expired = state.rows[0]?.expired === true;
					if (expired) break;
					await new Promise((resolve) => setTimeout(resolve, 25));
				}
				expect(expired).toBe(true);
				await guard.query('COMMIT');
				transactionOpen = false;

				await expect(completePromise).resolves.toBe(false);
				await expect(deferPromise).resolves.toBe(false);
				await expect(notFoundPromise).resolves.toBe(false);
				const unchanged = await pool.query<{
					expired: boolean;
					lookup_lease_id: string;
					status: string;
				}>(
					`SELECT status, lookup_lease_id,
					        lookup_lease_expires_at <= clock_timestamp() AS expired
					 FROM job_billing_records
					 WHERE id = $1`,
					[recordId]
				);
				expect(unchanged.rows[0]).toEqual({ expired: true, lookup_lease_id: billingLease, status: 'pending' });
			} finally {
				if (transactionOpen) await guard.query('ROLLBACK');
				guard.release();
				await Promise.allSettled(pending);
			}
		},
		20_000
	);

	it('leases late billing work and applies a found consume/refund summary with lease fencing', async () => {
		const userId = await createUser();
		const jobId = await createJob(userId);
		const job = await claimedJob(jobId);
		const attempt = await start(job);
		await repository.markDispatched({ attemptId: attempt.attemptId, jobId, leaseId: job.leaseId });
		await repository.settle({
			attempt: { errorCode: null, httpStatus: 200, id: attempt.attemptId, status: 'succeeded' },
			errorCode: null,
			errorMessage: null,
			images: [output(userId, jobId, 10)],
			jobId,
			leaseId: job.leaseId,
			status: 'succeeded'
		});
		const billingLease = randomUUID();
		const claimed = await repository.claimBilling({ leaseDurationMs: 60_000, leaseId: billingLease, limit: 10 });
		expect(claimed).toHaveLength(1);
		expect(claimed[0]).toMatchObject({ jobId, requestId: attempt.requestId, tokenId: 7 });
		expect(
			await repository.completeBilling({
				consumeQuota: 120,
				leaseId: randomUUID(),
				model,
				recordId: claimed[0]!.id,
				refundQuota: 20,
				status: 'found'
			})
		).toBe(false);
		clockNow = new Date(now.getTime() + 60_001);
		expect(
			await repository.completeBilling({
				consumeQuota: 120,
				leaseId: billingLease,
				model,
				recordId: claimed[0]!.id,
				refundQuota: 20,
				status: 'found'
			})
		).toBe(false);
		const replacementLease = randomUUID();
		const reclaimed = await repository.claimBilling({
			leaseDurationMs: 60_000,
			leaseId: replacementLease,
			limit: 10
		});
		expect(reclaimed).toMatchObject([{ id: claimed[0]!.id, lookupAttempts: 2 }]);
		expect(
			await repository.completeBilling({
				consumeQuota: 120,
				leaseId: replacementLease,
				model,
				recordId: claimed[0]!.id,
				refundQuota: 20,
				status: 'found'
			})
		).toBe(true);
		const row = await pool.query<{ consume_quota: string; net_quota: string; refund_quota: string; status: string }>(
			`SELECT consume_quota::text, refund_quota::text, net_quota::text, status
			 FROM job_billing_records WHERE id = $1`,
			[claimed[0]!.id]
		);
		expect(row.rows[0]).toEqual({ consume_quota: '120', net_quota: '100', refund_quota: '20', status: 'found' });
	});

	it('settles a completed zero-charge request while preserving the recorded job model', async () => {
		const userId = await createUser();
		const jobId = await createJob(userId);
		const job = await claimedJob(jobId);
		const attempt = await start(job);
		await repository.markDispatched({ attemptId: attempt.attemptId, jobId, leaseId: job.leaseId });
		await repository.settle({
			attempt: { errorCode: null, httpStatus: 200, id: attempt.attemptId, status: 'succeeded' },
			errorCode: null,
			errorMessage: null,
			images: [output(userId, jobId, 10)],
			jobId,
			leaseId: job.leaseId,
			status: 'succeeded'
		});

		const billingLease = randomUUID();
		const [claim] = await repository.claimBilling({
			leaseDurationMs: 60_000,
			leaseId: billingLease,
			limit: 10
		});
		expect(claim).toBeDefined();
		await expect(
			repository.completeBilling({
				consumeQuota: 0,
				leaseId: billingLease,
				model: null,
				recordId: claim!.id,
				refundQuota: 0,
				status: 'found'
			})
		).resolves.toBe(true);

		const row = await pool.query<{
			consume_quota: string;
			model: string;
			net_quota: string;
			refund_quota: string;
			status: string;
		}>(
			`SELECT model, consume_quota::text, refund_quota::text, net_quota::text, status
			 FROM job_billing_records WHERE id = $1`,
			[claim!.id]
		);
		expect(row.rows[0]).toEqual({
			consume_quota: '0',
			model,
			net_quota: '0',
			refund_quota: '0',
			status: 'found'
		});
	});
});
