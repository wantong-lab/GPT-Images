import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';

import { closeDbPool, createDbPool, runMigrations } from '$lib/server/db';
import {
	SubmissionRepository,
	SubmissionRepositoryError,
	type SubmitImageJobInput,
	type SubmissionInputFile
} from '$lib/server/jobs/submission-repository';
import { setTestIntegrationAvailable } from './integration-gate-fixture';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const MODEL_ID = 'submission-integration-model';
const MEBIBYTE = 1024 * 1024;
const MODEL_CAPABILITIES = Object.freeze({
	output_format: ['png'],
	quality: ['auto'],
	size: ['1024x1024']
});
const SETTING_DEFAULTS = {
	default_quota_bytes: 5_368_709_120,
	generation_service_paused: false,
	max_outputs_per_job: 10,
	per_user_queued_limit: 3,
	per_user_running_limit: 1
} as const;

let nextNewApiUserId = BigInt(Date.now()) * 1_000_000n;

function nextExternalUserId(): string {
	nextNewApiUserId += 1n;
	return nextNewApiUserId.toString();
}

function fingerprint(byte: number): Buffer {
	return Buffer.alloc(32, byte);
}

function submissionInput(
	userId: string,
	overrides: Partial<SubmitImageJobInput> = {}
): SubmitImageJobInput {
	return {
		conversationId: overrides.conversationId ?? randomUUID(),
		expectedModelCapabilities: MODEL_CAPABILITIES,
		idempotencyKey: randomUUID(),
		inputFiles: [],
		jobId: randomUUID(),
		mode: 'generation',
		model: MODEL_ID,
		params: { output_format: 'png', quality: 'auto', size: '1024x1024' },
		prompt: 'integration prompt',
		requestFingerprint: fingerprint(1),
		requestedOutputs: 1,
		retryOfJobId: null,
		tokenId: 42,
		userId,
		...overrides
	};
}

function inputFile(
	input: SubmitImageJobInput,
	overrides: Partial<SubmissionInputFile> = {}
): SubmissionInputFile {
	const id = overrides.id ?? randomUUID();
	return {
		height: 1,
		id,
		kind: 'reference',
		mimeType: 'image/png',
		originalName: 'reference.png',
		position: 0,
		sha256: fingerprint(9),
		sizeBytes: 25,
		storageKey: `users/${input.userId}/${input.jobId}/${id}.png`,
		width: 1,
		...overrides
	};
}

function rejectionCodes(results: PromiseSettledResult<unknown>[]): string[] {
	return results.flatMap((result) => {
		if (result.status === 'fulfilled') return [];
		return result.reason instanceof SubmissionRepositoryError ? [result.reason.code] : ['UNKNOWN'];
	});
}

describe('image job submission repository', () => {
	it('requires TEST_DATABASE_URL; integration tests never silently skip', () => {
		if (!testDatabaseUrl) {
			throw new Error(
				'TEST_DATABASE_URL is required for job submission integration tests (start the independent image PostgreSQL service first)'
			);
		}
	});

	if (!testDatabaseUrl) return;

	let pool: Pool;
	let repository: SubmissionRepository;
	let adminId: string;
	let originalSettings: Map<string, unknown>;
	const users = new Set<string>();

	async function setSetting(key: keyof typeof SETTING_DEFAULTS, value: unknown): Promise<void> {
		await pool.query('UPDATE app_settings SET value = $2::jsonb WHERE key = $1', [
			key,
			JSON.stringify(value)
		]);
	}

	async function configureModel(reservationBytesPerOutput: number): Promise<void> {
		await pool.query(
			`INSERT INTO model_capabilities
			 (model_id, enabled, display_name, capabilities, reservation_bytes_per_output, updated_by)
			 VALUES ($1, true, 'Submission integration model', $2::jsonb, $3, $4)
			 ON CONFLICT (model_id) DO UPDATE
			 SET enabled = EXCLUDED.enabled,
			     capabilities = EXCLUDED.capabilities,
			     reservation_bytes_per_output = EXCLUDED.reservation_bytes_per_output,
			     updated_by = EXCLUDED.updated_by`,
			[MODEL_ID, JSON.stringify(MODEL_CAPABILITIES), reservationBytesPerOutput, adminId]
		);
	}

	async function createUser(): Promise<string> {
		const userId = randomUUID();
		await pool.query(
			`INSERT INTO user_profiles
			 (id, new_api_user_id, username, role, status, last_verified_at)
			 VALUES ($1, $2, $3, 1, 1, now())`,
			[userId, nextExternalUserId(), `submission-${userId}`]
		);
		await pool.query('INSERT INTO storage_accounts (user_id) VALUES ($1)', [userId]);
		users.add(userId);
		return userId;
	}

	async function setUserQuota(
		userId: string,
		mode: 'fixed' | 'inherit' | 'unlimited',
		quotaBytes: number | null
	): Promise<void> {
		await pool.query(
			`INSERT INTO user_storage_quotas (user_id, mode, quota_bytes, updated_by)
			 VALUES ($1, $2, $3, $4)
			 ON CONFLICT (user_id) DO UPDATE
			 SET mode = EXCLUDED.mode,
			     quota_bytes = EXCLUDED.quota_bytes,
			     updated_by = EXCLUDED.updated_by`,
			[userId, mode, quotaBytes, adminId]
		);
	}

	async function createBareEditJob(userId: string): Promise<string> {
		const jobId = randomUUID();
		await pool.query(
			`INSERT INTO image_jobs
			 (id, user_id, token_id, mode, status, model, requested_outputs,
			  idempotency_key, request_fingerprint)
			 VALUES ($1, $2, 1, 'edit', 'queued', $3, 1, $4, $5)`,
			[jobId, userId, MODEL_ID, randomUUID(), fingerprint(60)]
		);
		return jobId;
	}

	async function insertDirectInput(
		userId: string,
		jobId: string,
		overrides: {
			height?: number;
			position?: number;
			sizeBytes?: number;
			width?: number;
		} = {}
	): Promise<string> {
		const fileId = randomUUID();
		await pool.query(
			`INSERT INTO job_input_files
			 (id, job_id, user_id, kind, position, storage_key, original_name,
			  mime_type, size_bytes, width, height, sha256)
			 VALUES ($1, $2, $3, 'reference', $4, $5, 'direct.png',
			         'image/png', $6, $7, $8, $9)`,
			[
				fileId,
				jobId,
				userId,
				overrides.position ?? 0,
				`users/${userId}/${jobId}/${fileId}.png`,
				overrides.sizeBytes ?? 1,
				overrides.width ?? 1,
				overrides.height ?? 1,
				fingerprint(61)
			]
		);
		return fileId;
	}

	function delayedFirstCommitPool(outcome: 'commit' | 'rollback'): {
		database: Pool;
		finished: Promise<void>;
	} {
		let firstConnection = true;
		let resolveFinished!: () => void;
		let rejectFinished!: (error: unknown) => void;
		const finished = new Promise<void>((resolve, reject) => {
			resolveFinished = resolve;
			rejectFinished = reject;
		});
		const database = {
			connect: async () => {
				const client = await pool.connect();
				if (!firstConnection) return client;
				firstConnection = false;
				let completionScheduled = false;
				return new Proxy(client, {
					get(target, property) {
						if (property === 'query') {
							return async (sql: string, values?: unknown[]) => {
								if (sql === 'COMMIT' && !completionScheduled) {
									completionScheduled = true;
									setTimeout(() => {
										void client.query(outcome === 'commit' ? 'COMMIT' : 'ROLLBACK').then(
											() => {
												client.release();
												resolveFinished();
											},
											(error: unknown) => {
												client.release(true);
												rejectFinished(error);
											}
										);
									}, 100);
									const error = new Error('simulated local COMMIT acknowledgement loss');
									Object.assign(error, { code: 'ECONNRESET' });
									throw error;
								}
								return client.query(sql, values);
							};
						}
						if (property === 'release') return () => undefined;
						const value = Reflect.get(target, property, target);
						return typeof value === 'function' ? value.bind(target) : value;
					}
				}) as PoolClient;
			},
			query: pool.query.bind(pool)
		} as unknown as Pool;
		return { database, finished };
	}

	beforeAll(async () => {
		pool = createDbPool(testDatabaseUrl, { max: 20 });
		await runMigrations(pool, { migrationsDir: 'migrations' });
		const settings = await pool.query<{ key: string; value: unknown }>(
			`SELECT key, value FROM app_settings WHERE key = ANY($1::text[])`,
			[Object.keys(SETTING_DEFAULTS)]
		);
		originalSettings = new Map(settings.rows.map((row) => [row.key, row.value]));

		adminId = randomUUID();
		await pool.query(
			`INSERT INTO user_profiles
			 (id, new_api_user_id, username, role, status, last_verified_at)
			 VALUES ($1, $2, 'submission-test-admin', 100, 1, now())`,
			[adminId, nextExternalUserId()]
		);
		repository = new SubmissionRepository(pool);
	});

	beforeEach(async () => {
		for (const [key, value] of Object.entries(SETTING_DEFAULTS)) {
			await setSetting(key as keyof typeof SETTING_DEFAULTS, value);
		}
		await setTestIntegrationAvailable(pool);
		await configureModel(100);
	});

	it('cannot commit a new job after an unavailable transition wins the integration row lock', async () => {
		const userId = await createUser();
		const input = submissionInput(userId);
		const blocker = await pool.connect();
		let transactionOpen = false;
		try {
			await blocker.query('BEGIN');
			transactionOpen = true;
			await blocker.query(
				`SELECT singleton
				 FROM integration_control
				 WHERE singleton = true
				 FOR UPDATE`
			);
			const submission = repository.submit(input);
			await new Promise((resolve) => setTimeout(resolve, 50));
			await blocker.query(
				`UPDATE integration_control
				 SET availability = 'unavailable', availability_epoch = availability_epoch + 1
				 WHERE singleton = true`
			);
			await blocker.query('COMMIT');
			transactionOpen = false;

			await expect(submission).rejects.toMatchObject({ code: 'INTEGRATION_UNAVAILABLE' });
			const jobs = await pool.query('SELECT 1 FROM image_jobs WHERE id = $1', [input.jobId]);
			expect(jobs.rowCount).toBe(0);
		} finally {
			if (transactionOpen) await blocker.query('ROLLBACK');
			blocker.release();
		}
	});

	afterAll(async () => {
		if (!pool) return;
		const userIds = [...users];
		if (userIds.length > 0) {
			await pool.query('DELETE FROM job_input_files WHERE user_id = ANY($1::uuid[])', [userIds]);
			await pool.query('DELETE FROM image_jobs WHERE user_id = ANY($1::uuid[])', [userIds]);
			await pool.query('DELETE FROM user_storage_quotas WHERE user_id = ANY($1::uuid[])', [userIds]);
			await pool.query('DELETE FROM storage_accounts WHERE user_id = ANY($1::uuid[])', [userIds]);
			await pool.query('DELETE FROM user_profiles WHERE id = ANY($1::uuid[])', [userIds]);
		}
		await pool.query('DELETE FROM model_capabilities WHERE model_id = $1', [MODEL_ID]);
		for (const [key, value] of originalSettings) {
			await pool.query('UPDATE app_settings SET value = $2::jsonb WHERE key = $1', [
				key,
				JSON.stringify(value)
			]);
		}
		await pool.query('DELETE FROM user_profiles WHERE id = $1', [adminId]);
		await closeDbPool(pool);
	});

	it('installs active-job lookup and rejects impossible input metadata at the database boundary', async () => {
		const index = await pool.query<{ indexname: string }>(
			`SELECT indexname
			 FROM pg_indexes
			 WHERE schemaname = current_schema()
			   AND indexname = 'image_jobs_user_active_status_idx'`
		);
		expect(index.rowCount).toBe(1);

		const userId = await createUser();
		const jobId = randomUUID();
		await pool.query(
			`INSERT INTO image_jobs
			 (id, user_id, token_id, mode, status, model, requested_outputs,
			  idempotency_key, request_fingerprint)
			 VALUES ($1, $2, 1, 'edit', 'queued', $3, 1, $4, $5)`,
			[jobId, userId, MODEL_ID, randomUUID(), fingerprint(2)]
		);

		const emptyId = randomUUID();
		await expect(
			pool.query(
				`INSERT INTO job_input_files
				 (id, job_id, user_id, kind, position, storage_key, original_name,
				  mime_type, size_bytes, width, height, sha256)
				 VALUES ($1, $2, $3, 'reference', 0, $4, 'empty.png',
				         'image/png', 0, 1, 1, $5)`,
				[emptyId, jobId, userId, `users/${userId}/${jobId}/${emptyId}.png`, fingerprint(3)]
			)
		).rejects.toThrow();

		const mismatchId = randomUUID();
		await expect(
			pool.query(
				`INSERT INTO job_input_files
				 (id, job_id, user_id, kind, position, storage_key, original_name,
				  mime_type, size_bytes, width, height, sha256)
				 VALUES ($1, $2, $3, 'mask', 0, $4, 'mask.jpg',
				         'image/jpeg', 1, 1, 1, $5)`,
				[mismatchId, jobId, userId, `users/${userId}/${jobId}/${mismatchId}.jpg`, fingerprint(4)]
			)
		).rejects.toThrow();
	});

	it('rejects a directly inserted input file larger than 10 MiB', async () => {
		const userId = await createUser();
		const jobId = await createBareEditJob(userId);

		await expect(
			insertDirectInput(userId, jobId, { sizeBytes: 10 * MEBIBYTE + 1 })
		).rejects.toThrow();
	});

	it('rejects duplicate active input positions while allowing a deleted position to be reused', async () => {
		const userId = await createUser();
		const jobId = await createBareEditJob(userId);
		const firstId = await insertDirectInput(userId, jobId, { position: 0 });

		await expect(insertDirectInput(userId, jobId, { position: 0 })).rejects.toThrow();
		await pool.query(
			`UPDATE job_input_files
			 SET delete_state = 'deleted', storage_key = NULL, deleted_at = now()
			 WHERE id = $1`,
			[firstId]
		);
		await expect(insertDirectInput(userId, jobId, { position: 0 })).resolves.toBeTypeOf('string');
	});

	it('uses bigint pixel multiplication and rejects an input above 25 megapixels', async () => {
		const userId = await createUser();
		const jobId = await createBareEditJob(userId);

		await expect(
			insertDirectInput(userId, jobId, { height: 5_000, width: 5_001 })
		).rejects.toThrow();
	});

	it('rejects active input bytes above 50 MiB while allowing the exact boundary', async () => {
		const userId = await createUser();
		const jobId = await createBareEditJob(userId);
		for (let position = 0; position < 5; position += 1) {
			await insertDirectInput(userId, jobId, { position, sizeBytes: 10 * MEBIBYTE });
		}

		await expect(
			insertDirectInput(userId, jobId, { position: 5, sizeBytes: 1 })
		).rejects.toThrow();
	});

	it('serializes concurrent inserts that would jointly exceed 50 MiB', async () => {
		const userId = await createUser();
		const jobId = await createBareEditJob(userId);
		for (let position = 0; position < 4; position += 1) {
			await insertDirectInput(userId, jobId, { position, sizeBytes: 10 * MEBIBYTE });
		}

		const results = await Promise.allSettled([
			insertDirectInput(userId, jobId, { position: 4, sizeBytes: 6 * MEBIBYTE }),
			insertDirectInput(userId, jobId, { position: 5, sizeBytes: 6 * MEBIBYTE })
		]);
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
		expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);

		const total = await pool.query<{ total: string }>(
			`SELECT COALESCE(sum(size_bytes), 0)::text AS total
			 FROM job_input_files
			 WHERE job_id = $1 AND delete_state <> 'deleted'`,
			[jobId]
		);
		expect(Number(total.rows[0]?.total)).toBeLessThanOrEqual(50 * MEBIBYTE);
	});

	it('serializes equal idempotency keys into one job and one reservation', async () => {
		const userId = await createUser();
		const idempotencyKey = randomUUID();
		const conversationId = randomUUID();
		const requestFingerprint = fingerprint(5);
		const attempts = Array.from({ length: 12 }, () =>
			repository.submit(
				submissionInput(userId, {
					conversationId,
					idempotencyKey,
					jobId: randomUUID(),
					requestFingerprint
				})
			)
		);

		const results = await Promise.all(attempts);
		expect(results.filter((result) => result.kind === 'created')).toHaveLength(1);
		expect(results.filter((result) => result.kind === 'replay')).toHaveLength(11);
		expect(new Set(results.map((result) => result.job.id))).toHaveLength(1);

		const jobs = await pool.query<{ count: string }>(
			'SELECT count(*)::text AS count FROM image_jobs WHERE user_id = $1',
			[userId]
		);
		const account = await pool.query<{ reserved_bytes: string; temporary_bytes: string }>(
			`SELECT reserved_bytes::text, temporary_bytes::text
			 FROM storage_accounts WHERE user_id = $1`,
			[userId]
		);
		expect(jobs.rows[0]?.count).toBe('1');
		expect(account.rows[0]).toEqual({ reserved_bytes: '100', temporary_bytes: '0' });
	});

	it('offers a read-only idempotency fast path without weakening the locked submit check', async () => {
		const userId = await createUser();
		const input = submissionInput(userId, { requestFingerprint: fingerprint(51) });
		await expect(
			repository.findIdempotent(
				userId,
				input.idempotencyKey,
				input.requestFingerprint,
				input.conversationId
			)
		).resolves.toEqual({ kind: 'missing' });

		const created = await repository.submit(input);
		await expect(
			repository.findIdempotent(
				userId,
				input.idempotencyKey,
				input.requestFingerprint,
				input.conversationId
			)
		).resolves.toMatchObject({ kind: 'match', job: { id: created.job.id } });
		await expect(
			repository.findIdempotent(
				userId,
				input.idempotencyKey,
				fingerprint(52),
				input.conversationId
			)
		).resolves.toEqual({ kind: 'conflict' });
		await expect(
			repository.findIdempotent(
				userId,
				input.idempotencyKey,
				input.requestFingerprint,
				randomUUID()
			)
		).resolves.toEqual({ kind: 'conflict' });
	});

	it('allows only one fingerprint to own a concurrently reused idempotency key', async () => {
		const userId = await createUser();
		const idempotencyKey = randomUUID();
		const results = await Promise.allSettled([
			repository.submit(
				submissionInput(userId, {
					idempotencyKey,
					requestFingerprint: fingerprint(6)
				})
			),
			repository.submit(
				submissionInput(userId, {
					idempotencyKey,
					requestFingerprint: fingerprint(7)
				})
			)
		]);

		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
		expect(rejectionCodes(results)).toEqual(['IDEMPOTENCY_CONFLICT']);
		const account = await pool.query<{ reserved_bytes: string }>(
			'SELECT reserved_bytes::text FROM storage_accounts WHERE user_id = $1',
			[userId]
		);
		expect(account.rows[0]?.reserved_bytes).toBe('100');
	});

	it('enforces queued capacity under concurrent unique submissions', async () => {
		const userId = await createUser();
		await setSetting('per_user_queued_limit', 2);
		const results = await Promise.allSettled(
			Array.from({ length: 8 }, (_, index) =>
				repository.submit(
					submissionInput(userId, {
						requestFingerprint: fingerprint(20 + index)
					})
				)
			)
		);

		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(2);
		expect(rejectionCodes(results)).toEqual(Array(6).fill('QUEUE_LIMIT_REACHED'));
		const account = await pool.query<{ reserved_bytes: string }>(
			'SELECT reserved_bytes::text FROM storage_accounts WHERE user_id = $1',
			[userId]
		);
		expect(account.rows[0]?.reserved_bytes).toBe('200');
	});

	it('returns a stable output-limit error with no job or account side effects', async () => {
		const userId = await createUser();
		await setSetting('max_outputs_per_job', 1);

		await expect(
			repository.submit(submissionInput(userId, { requestedOutputs: 2 }))
		).rejects.toMatchObject({
			code: 'OUTPUT_LIMIT_EXCEEDED',
			details: { limit: 1 }
		});
		const jobs = await pool.query<{ count: string }>(
			'SELECT count(*)::text AS count FROM image_jobs WHERE user_id = $1',
			[userId]
		);
		const account = await pool.query<{ reserved_bytes: string; temporary_bytes: string }>(
			`SELECT reserved_bytes::text, temporary_bytes::text
			 FROM storage_accounts WHERE user_id = $1`,
			[userId]
		);
		expect(jobs.rows[0]?.count).toBe('0');
		expect(account.rows[0]).toEqual({ reserved_bytes: '0', temporary_bytes: '0' });
	});

	it('allows queued work while the running limit is already occupied', async () => {
		const userId = await createUser();
		const processingJobId = randomUUID();
		await pool.query(
			`INSERT INTO image_jobs
			 (id, user_id, token_id, mode, status, model, requested_outputs,
			  idempotency_key, request_fingerprint, processing_started_at, lease_expires_at,
			  worker_lease_id)
			 VALUES ($1, $2, 1, 'generation', 'processing', $3, 1, $4, $5, now(),
			         now() + interval '5 minutes', $6)`,
			[processingJobId, userId, MODEL_ID, randomUUID(), fingerprint(30), randomUUID()]
		);

		await expect(repository.submit(submissionInput(userId))).resolves.toMatchObject({
			kind: 'created',
			job: { status: 'queued' }
		});
	});

	it('accepts an exact finite quota boundary and rejects one byte above it atomically', async () => {
		await configureModel(100);
		const exactUserId = await createUser();
		await setUserQuota(exactUserId, 'fixed', 125);
		const exactInput = submissionInput(exactUserId, { mode: 'edit' });
		exactInput.inputFiles = [inputFile(exactInput, { sizeBytes: 25 })];

		await expect(repository.submit(exactInput)).resolves.toMatchObject({
			job: { reservationBytes: 100 },
			kind: 'created'
		});

		const overUserId = await createUser();
		await setUserQuota(overUserId, 'fixed', 124);
		const overInput = submissionInput(overUserId, { mode: 'edit' });
		overInput.inputFiles = [inputFile(overInput, { sizeBytes: 25 })];
		await expect(repository.submit(overInput)).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });

		const overAccount = await pool.query<{ reserved_bytes: string; temporary_bytes: string }>(
			`SELECT reserved_bytes::text, temporary_bytes::text
			 FROM storage_accounts WHERE user_id = $1`,
			[overUserId]
		);
		expect(overAccount.rows[0]).toEqual({ reserved_bytes: '0', temporary_bytes: '0' });
	});

	it('records unlimited usage even when it exceeds the inherited default', async () => {
		const userId = await createUser();
		await setSetting('default_quota_bytes', 1);
		await setUserQuota(userId, 'unlimited', null);
		const input = submissionInput(userId, { mode: 'edit', requestedOutputs: 2 });
		input.inputFiles = [inputFile(input, { sizeBytes: 25 })];

		const result = await repository.submit(input);
		expect(result.job.reservationBytes).toBe(200);
		const account = await pool.query<{ reserved_bytes: string; temporary_bytes: string }>(
			`SELECT reserved_bytes::text, temporary_bytes::text
			 FROM storage_accounts WHERE user_id = $1`,
			[userId]
		);
		expect(account.rows[0]).toEqual({ reserved_bytes: '200', temporary_bytes: '25' });
	});

	it('does not oversell a finite quota under concurrent submissions', async () => {
		const userId = await createUser();
		await configureModel(150);
		await setUserQuota(userId, 'fixed', 250);

		const results = await Promise.allSettled([
			repository.submit(submissionInput(userId, { requestFingerprint: fingerprint(40) })),
			repository.submit(submissionInput(userId, { requestFingerprint: fingerprint(41) }))
		]);
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
		expect(rejectionCodes(results)).toEqual(['QUOTA_EXCEEDED']);
		const account = await pool.query<{ reserved_bytes: string }>(
			'SELECT reserved_bytes::text FROM storage_accounts WHERE user_id = $1',
			[userId]
		);
		expect(account.rows[0]?.reserved_bytes).toBe('150');
	});

	it('applies temporary bytes and model reservation times n in the same commit', async () => {
		const userId = await createUser();
		await configureModel(200);
		const input = submissionInput(userId, { mode: 'edit', requestedOutputs: 2 });
		input.inputFiles = [inputFile(input, { sizeBytes: 25 })];

		const result = await repository.submit(input);
		expect(result.job.reservationBytes).toBe(400);
		const state = await pool.query<{
			job_reservation: string;
			reserved_bytes: string;
			temporary_bytes: string;
		}>(
			`SELECT j.reservation_bytes::text AS job_reservation,
			        a.reserved_bytes::text,
			        a.temporary_bytes::text
			 FROM image_jobs j
			 JOIN storage_accounts a ON a.user_id = j.user_id
			 WHERE j.id = $1`,
			[result.job.id]
		);
		expect(state.rows[0]).toEqual({
			job_reservation: '400',
			reserved_bytes: '400',
			temporary_bytes: '25'
		});
	});

	it('rolls back the job and counters when input metadata violates a database constraint', async () => {
		const userId = await createUser();
		const input = submissionInput(userId, { mode: 'edit' });
		const invalid = inputFile(input, {
			mimeType: 'image/jpeg',
			storageKey: `users/${userId}/${input.jobId}/${randomUUID()}.png`
		});
		input.inputFiles = [invalid];

		await expect(repository.submit(input)).rejects.toBeInstanceOf(SubmissionRepositoryError);
		const jobs = await pool.query<{ count: string }>(
			'SELECT count(*)::text AS count FROM image_jobs WHERE user_id = $1',
			[userId]
		);
		const account = await pool.query<{ reserved_bytes: string; temporary_bytes: string }>(
			`SELECT reserved_bytes::text, temporary_bytes::text
			 FROM storage_accounts WHERE user_id = $1`,
			[userId]
		);
		expect(jobs.rows[0]?.count).toBe('0');
		expect(account.rows[0]).toEqual({ reserved_bytes: '0', temporary_bytes: '0' });
	});

	it('replays before pause, queue and quota admission checks', async () => {
		const userId = await createUser();
		const input = submissionInput(userId);
		const created = await repository.submit(input);
		await setSetting('generation_service_paused', true);
		await setSetting('per_user_queued_limit', 0);
		await setUserQuota(userId, 'fixed', 0);

		await expect(
			repository.submit(
				submissionInput(userId, {
					conversationId: input.conversationId,
					idempotencyKey: input.idempotencyKey,
					requestFingerprint: input.requestFingerprint
				})
			)
		).resolves.toMatchObject({ kind: 'replay', job: { id: created.job.id } });
	});

	it('resolves a lost COMMIT acknowledgement by reading the idempotency record on a fresh client', async () => {
		const userId = await createUser();
		let connectionCount = 0;
		const uncertainPool = {
			connect: async () => {
				connectionCount += 1;
				const client = await pool.connect();
				if (connectionCount > 1) return client;
				let lost = false;
				return new Proxy(client, {
					get(target, property, receiver) {
						if (property === 'query') {
							return async (sql: string, values?: unknown[]) => {
								const result = await client.query(sql, values);
								if (sql === 'COMMIT' && !lost) {
									lost = true;
									const error = new Error('simulated lost commit acknowledgement');
									Object.assign(error, { code: 'ECONNRESET' });
									throw error;
								}
								return result;
							};
						}
						return Reflect.get(target, property, receiver);
					}
				}) as PoolClient;
			},
			query: pool.query.bind(pool)
		} as unknown as Pool;
		const uncertainRepository = new SubmissionRepository(uncertainPool);

		const result = await uncertainRepository.submit(submissionInput(userId));
		expect(result.kind).toBe('created');
		const count = await pool.query<{ count: string }>(
			'SELECT count(*)::text AS count FROM image_jobs WHERE user_id = $1',
			[userId]
		);
		expect(count.rows[0]?.count).toBe('1');
	});

	it('waits for an in-flight COMMIT before resolving the durable idempotency row', async () => {
		const userId = await createUser();
		const delayed = delayedFirstCommitPool('commit');
		const uncertainRepository = new SubmissionRepository(delayed.database);

		try {
			await expect(uncertainRepository.submit(submissionInput(userId))).resolves.toMatchObject({
				kind: 'created',
				job: { status: 'queued' }
			});
		} finally {
			await delayed.finished;
		}
		const count = await pool.query<{ count: string }>(
			'SELECT count(*)::text AS count FROM image_jobs WHERE user_id = $1',
			[userId]
		);
		expect(count.rows[0]?.count).toBe('1');
	});

	it('retains staged files when the in-flight transaction finishes without an idempotency row', async () => {
		const userId = await createUser();
		const delayed = delayedFirstCommitPool('rollback');
		const uncertainRepository = new SubmissionRepository(delayed.database);

		try {
			await expect(uncertainRepository.submit(submissionInput(userId))).rejects.toMatchObject({
				code: 'COMMIT_OUTCOME_UNKNOWN',
				stagedFileDisposition: 'retain'
			});
		} finally {
			await delayed.finished;
		}
		const count = await pool.query<{ count: string }>(
			'SELECT count(*)::text AS count FROM image_jobs WHERE user_id = $1',
			[userId]
		);
		expect(count.rows[0]?.count).toBe('0');
	});

	it('retains staged files when the resolution query itself is unavailable', async () => {
		const userId = await createUser();
		let connectionCount = 0;
		const database = {
			connect: async () => {
				connectionCount += 1;
				const client = await pool.connect();
				if (connectionCount > 1) {
					return new Proxy(client, {
						get(target, property) {
							if (property === 'query') {
								return async (sql: string, values?: unknown[]) => {
									if (sql.includes('FROM image_jobs')) throw new Error('resolution query unavailable');
									return client.query(sql, values);
								};
							}
							const value = Reflect.get(target, property, target);
							return typeof value === 'function' ? value.bind(target) : value;
						}
					}) as PoolClient;
				}
				let lost = false;
				return new Proxy(client, {
					get(target, property) {
						if (property === 'query') {
							return async (sql: string, values?: unknown[]) => {
								const result = await client.query(sql, values);
								if (sql === 'COMMIT' && !lost) {
									lost = true;
									throw new Error('simulated lost COMMIT acknowledgement');
								}
								return result;
							};
						}
						const value = Reflect.get(target, property, target);
						return typeof value === 'function' ? value.bind(target) : value;
					}
				}) as PoolClient;
			},
			query: async () => {
				throw new Error('resolution query unavailable');
			}
		} as unknown as Pool;
		const uncertainRepository = new SubmissionRepository(database);

		await expect(uncertainRepository.submit(submissionInput(userId))).rejects.toMatchObject({
			code: 'COMMIT_OUTCOME_UNKNOWN',
			stagedFileDisposition: 'retain'
		});
	});

	it('does not recursively resolve a failed resolution COMMIT and retains staged files', async () => {
		const userId = await createUser();
		let connectionCount = 0;
		const database = {
			connect: async () => {
				connectionCount += 1;
				const client = await pool.connect();
				let lost = false;
				return new Proxy(client, {
					get(target, property) {
						if (property === 'query') {
							return async (sql: string, values?: unknown[]) => {
								const result = await client.query(sql, values);
								if (sql === 'COMMIT' && !lost) {
									lost = true;
									throw new Error(
										connectionCount === 1
											? 'original COMMIT acknowledgement lost'
											: 'resolution COMMIT acknowledgement lost'
									);
								}
								return result;
							};
						}
						const value = Reflect.get(target, property, target);
						return typeof value === 'function' ? value.bind(target) : value;
					}
				}) as PoolClient;
			},
			query: pool.query.bind(pool)
		} as unknown as Pool;
		const uncertainRepository = new SubmissionRepository(database);

		await expect(uncertainRepository.submit(submissionInput(userId))).rejects.toMatchObject({
			code: 'COMMIT_OUTCOME_UNKNOWN',
			stagedFileDisposition: 'retain'
		});
		expect(connectionCount).toBe(2);
	});
});
