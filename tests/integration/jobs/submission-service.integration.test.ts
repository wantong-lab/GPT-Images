import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import sharp from 'sharp';

import { closeDbPool, createDbPool, runMigrations } from '$lib/server/db';
import { CleanupRepository } from '$lib/server/jobs/cleanup-repository';
import { SubmissionRepository } from '$lib/server/jobs/submission-repository';
import {
	JobSubmissionService,
	type JobSubmissionServiceDependencies,
	type SubmissionLogger
} from '$lib/server/jobs/submission-service';
import { FileStorage } from '$lib/server/storage';
import type { ModelCapabilities } from '$lib/server/token/model-capabilities';
import { setTestIntegrationAvailable } from './integration-gate-fixture';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const MODEL_ID = `submission-service-${randomUUID()}`;
const RESERVATION_BYTES = 4096;
const MODEL_CAPABILITIES: ModelCapabilities = {
	input_fidelity: ['high', 'low'],
	max_reference_images: 10,
	modes: ['generation', 'edit'],
	n: { default: 1, max: 10, min: 1 },
	output_format: ['png'],
	quality: ['auto'],
	schema_version: 1,
	size: ['1024x1024'],
	supports_mask: true
};

interface TestIdentity {
	newApiUserId: number;
	userId: string;
}

interface ServiceFixture {
	enqueue: ReturnType<typeof vi.fn<(jobId: string) => Promise<void>>>;
	logger: { warn: ReturnType<typeof vi.fn<SubmissionLogger['warn']>> };
	service: JobSubmissionService;
}

let externalUserId = Date.now() * 1000;

function nextExternalUserId(): number {
	externalUserId += 1;
	return externalUserId;
}

function requestPayload(prompt: string): Record<string, unknown> {
	return {
		model: MODEL_ID,
		n: 1,
		output_format: 'png',
		prompt,
		quality: 'auto',
		size: '1024x1024',
		token_id: 42
	};
}

function ownedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
	copy.set(bytes);
	return copy.buffer;
}

function multipartRequest(
	prompt: string,
	options: {
		mask?: Uint8Array;
		referenceNames?: readonly string[];
		references?: readonly Uint8Array[];
	} = {}
): Request {
	const form = new FormData();
	form.append('request', JSON.stringify(requestPayload(prompt)));
	for (const [index, bytes] of (options.references ?? []).entries()) {
		form.append(
			'images',
			new Blob([ownedArrayBuffer(bytes)], { type: 'image/png' }),
			options.referenceNames?.[index] ?? `reference-${index}.png`
		);
	}
	if (options.mask) {
		form.append('mask', new Blob([ownedArrayBuffer(options.mask)], { type: 'image/png' }), 'mask.png');
	}
	return new Request('https://images.example.test/api/v1/jobs', { body: form, method: 'POST' });
}

async function storedFiles(root: string): Promise<string[]> {
	const files: string[] = [];
	const walk = async (directory: string): Promise<void> => {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const absolute = path.join(directory, entry.name);
			if (entry.isDirectory()) await walk(absolute);
			else if (entry.isFile()) files.push(path.relative(root, absolute));
		}
	};
	await walk(root);
	return files.sort();
}

describe('job submission service real chain', () => {
	it('requires TEST_DATABASE_URL; submission service integration never silently skips', () => {
		if (!testDatabaseUrl) {
			throw new Error(
				'TEST_DATABASE_URL is required for submission service integration tests (start a fresh independent image PostgreSQL service first)'
			);
		}
	});

	if (!testDatabaseUrl) return;

	let pool: Pool;
	let repository: SubmissionRepository;
	let storage: FileStorage;
	let storageRoot: string;
	let adminId: string;
	let originalGenerationPaused: unknown;
	let png: Buffer;
	let jpeg: Buffer;
	let testUsers: string[];

	async function createUser(): Promise<TestIdentity> {
		const userId = randomUUID();
		const newApiUserId = nextExternalUserId();
		await pool.query(
			`INSERT INTO user_profiles
			 (id, new_api_user_id, username, role, status, last_verified_at)
			 VALUES ($1, $2, $3, 1, 1, now())`,
			[userId, newApiUserId, `submission-service-${userId}`]
		);
		await pool.query('INSERT INTO storage_accounts (user_id) VALUES ($1)', [userId]);
		testUsers.push(userId);
		return { newApiUserId, userId };
	}

	function createService(
		enqueueFailure?: Error,
		serviceStorage: JobSubmissionServiceDependencies['storage'] = storage,
		serviceRepository: JobSubmissionServiceDependencies['repository'] = repository
	): ServiceFixture {
		const enqueue = vi.fn<(jobId: string) => Promise<void>>();
		if (enqueueFailure) enqueue.mockRejectedValue(enqueueFailure);
		else enqueue.mockResolvedValue(undefined);
		const logger = { warn: vi.fn<SubmissionLogger['warn']>() };
		const listModels = vi.fn().mockResolvedValue([
			{
				capabilities: MODEL_CAPABILITIES,
				display_name: 'Submission service model',
				id: MODEL_ID,
				reservation_bytes_per_output: RESERVATION_BYTES
			}
		]);
		const dependencies = {
			enqueue,
			logger,
			repository: serviceRepository,
			storage: serviceStorage,
			tokens: { listModels }
		} satisfies JobSubmissionServiceDependencies;
		return { enqueue, logger, service: new JobSubmissionService(dependencies) };
	}

	function submissionCommitFaultPool(
		outcome: 'commit' | 'resolution-unavailable' | 'rollback'
	): { database: Pool; finished: Promise<void> } {
		let injected = false;
		let resolveFinished!: () => void;
		let rejectFinished!: (error: unknown) => void;
		const finished = new Promise<void>((resolve, reject) => {
			resolveFinished = resolve;
			rejectFinished = reject;
		});
		const database = {
			connect: async () => {
				const client = await pool.connect();
				let delayedCompletion = false;
				let submissionTransaction = false;
				return new Proxy(client, {
					get(target, property) {
						if (property === 'query') {
							return async (sql: string, values?: unknown[]) => {
								if (sql.includes('INSERT INTO image_jobs')) submissionTransaction = true;
								if (
									outcome === 'resolution-unavailable' &&
									injected &&
									!submissionTransaction &&
									sql.includes('FROM image_jobs')
								) {
									throw new Error('simulated resolution database outage');
								}
								if (sql === 'COMMIT' && submissionTransaction && !injected) {
									injected = true;
									if (outcome === 'rollback') {
										delayedCompletion = true;
										setTimeout(() => {
											void client.query('ROLLBACK').then(
												() => {
													client.release();
													resolveFinished();
												},
												(error: unknown) => {
													client.release(true);
													rejectFinished(error);
												}
											);
										}, 40);
										throw new Error('simulated lost commit acknowledgement before rollback');
									}
									await client.query(sql, values);
									resolveFinished();
									throw new Error('simulated lost commit acknowledgement after commit');
								}
								return client.query(sql, values);
							};
						}
						if (property === 'release') {
							return (destroy?: boolean) => {
								if (!delayedCompletion) client.release(destroy);
							};
						}
						const value = Reflect.get(target, property, target);
						return typeof value === 'function' ? value.bind(target) : value;
					}
				}) as PoolClient;
			},
			query: pool.query.bind(pool)
		} as unknown as Pool;
		return { database, finished };
	}

	async function submit(
		service: JobSubmissionService,
		identity: TestIdentity,
		options: {
			idempotencyKey?: string;
			mask?: Uint8Array;
			prompt?: string;
			referenceNames?: readonly string[];
			references?: readonly Uint8Array[];
		} = {}
	) {
		return service.submit({
			idempotencyKey: options.idempotencyKey ?? randomUUID(),
			identity,
			request: multipartRequest(options.prompt ?? 'integration prompt', options),
			requestId: `req_${randomUUID()}`
		});
	}

	async function retry(
		service: JobSubmissionService,
		identity: TestIdentity,
		sourceJobId: string,
		idempotencyKey = randomUUID()
	) {
		return service.retry({
			idempotencyKey,
			identity,
			requestId: `req_retry_${randomUUID()}`,
			sourceJobId
		});
	}

	async function regenerate(
		service: JobSubmissionService,
		identity: TestIdentity,
		sourceJobId: string,
		idempotencyKey = randomUUID()
	) {
		return service.regenerate({
			idempotencyKey,
			identity,
			requestId: `req_regenerate_${randomUUID()}`,
			sourceJobId
		});
	}

	async function persistedState(userId: string) {
		const jobs = await pool.query<{
			id: string;
			mode: string;
			prompt: string;
			reservation_bytes: string;
			retry_of_job_id: string | null;
			status: string;
		}>(
			`SELECT id, mode, prompt, reservation_bytes::text, retry_of_job_id, status
			 FROM image_jobs WHERE user_id = $1 ORDER BY created_at, id`,
			[userId]
		);
		const inputs = await pool.query<{
			kind: string;
			mime_type: string;
			position: number;
			size_bytes: string;
			storage_key: string;
		}>(
			`SELECT kind, position, storage_key, mime_type, size_bytes::text
			 FROM job_input_files WHERE user_id = $1 ORDER BY kind, position`,
			[userId]
		);
		const account = await pool.query<{
			reserved_bytes: string;
			result_bytes: string;
			temporary_bytes: string;
		}>(
			`SELECT result_bytes::text, temporary_bytes::text, reserved_bytes::text
			 FROM storage_accounts WHERE user_id = $1`,
			[userId]
		);
		return { account: account.rows[0], inputs: inputs.rows, jobs: jobs.rows };
	}

	async function expectZeroSideEffects(identity: TestIdentity): Promise<void> {
		const state = await persistedState(identity.userId);
		expect(state.jobs).toEqual([]);
		expect(state.inputs).toEqual([]);
		expect(state.account).toEqual({
			reserved_bytes: '0',
			result_bytes: '0',
			temporary_bytes: '0'
		});
		expect(await storedFiles(storageRoot)).toEqual([]);
	}

	async function makeRetryable(jobId: string, userId: string, expiresAt: Date): Promise<void> {
		await pool.query(
			`UPDATE image_jobs
			 SET status = 'failed', reservation_bytes = 0, finished_at = now(),
			     error_code = 'TEST_FAILURE', error_message = 'safe'
			 WHERE id = $1`,
			[jobId]
		);
		await pool.query('UPDATE job_input_files SET expires_at = $2 WHERE job_id = $1', [
			jobId,
			expiresAt
		]);
		await pool.query('UPDATE storage_accounts SET reserved_bytes = 0 WHERE user_id = $1', [userId]);
	}

	beforeAll(async () => {
		pool = createDbPool(testDatabaseUrl, { max: 6 });
		await runMigrations(pool, { migrationsDir: 'migrations' });
		const setting = await pool.query<{ value: unknown }>(
			"SELECT value FROM app_settings WHERE key = 'generation_service_paused'"
		);
		originalGenerationPaused = setting.rows[0]?.value;
		adminId = randomUUID();
		await pool.query(
			`INSERT INTO user_profiles
			 (id, new_api_user_id, username, role, status, last_verified_at)
			 VALUES ($1, $2, 'submission-service-admin', 100, 1, now())`,
			[adminId, nextExternalUserId()]
		);
		await pool.query(
			`INSERT INTO model_capabilities
			 (model_id, enabled, display_name, capabilities, reservation_bytes_per_output, updated_by)
			 VALUES ($1, true, 'Submission service model', $2::jsonb, $3, $4)`,
			[MODEL_ID, JSON.stringify(MODEL_CAPABILITIES), RESERVATION_BYTES, adminId]
		);
		png = await sharp({
			create: { background: { alpha: 1, b: 40, g: 30, r: 20 }, channels: 4, height: 2, width: 2 }
		})
			.png()
			.toBuffer();
		jpeg = await sharp(png).jpeg().toBuffer();
		repository = new SubmissionRepository(pool);
	});

	beforeEach(async () => {
		testUsers = [];
		storageRoot = await mkdtemp(path.join(tmpdir(), 'submission-service-storage-'));
		await chmod(storageRoot, 0o700);
		storage = new FileStorage({ root: storageRoot });
		await pool.query(
			"UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'generation_service_paused'"
		);
		await setTestIntegrationAvailable(pool);
	});

	afterEach(async () => {
		if (testUsers.length > 0) {
			await pool.query('DELETE FROM job_input_files WHERE user_id = ANY($1::uuid[])', [testUsers]);
			await pool.query('DELETE FROM image_jobs WHERE user_id = ANY($1::uuid[])', [testUsers]);
			await pool.query('DELETE FROM user_storage_quotas WHERE user_id = ANY($1::uuid[])', [testUsers]);
			await pool.query('DELETE FROM storage_accounts WHERE user_id = ANY($1::uuid[])', [testUsers]);
			await pool.query('DELETE FROM user_profiles WHERE id = ANY($1::uuid[])', [testUsers]);
		}
		await rm(storageRoot, { force: true, recursive: true });
	});

	afterAll(async () => {
		if (!pool) return;
		await pool.query('DELETE FROM model_capabilities WHERE model_id = $1', [MODEL_ID]);
		await pool.query('UPDATE app_settings SET value = $1::jsonb WHERE key = $2', [
			JSON.stringify(originalGenerationPaused),
			'generation_service_paused'
		]);
		await pool.query('DELETE FROM user_profiles WHERE id = $1', [adminId]);
		await closeDbPool(pool);
	});

	it('creates an edit job, input rows, files and account counters from real PNG multipart data', async () => {
		const identity = await createUser();
		const fixture = createService();

		const result = await submit(fixture.service, identity, { mask: png, references: [png] });

		expect(result).toMatchObject({ disposition: 'created', job: { status: 'queued' } });
		const state = await persistedState(identity.userId);
		expect(state.jobs).toEqual([
			expect.objectContaining({
				id: result.job.id,
				mode: 'edit',
				reservation_bytes: String(RESERVATION_BYTES),
				status: 'queued'
			})
		]);
		expect(state.inputs).toEqual([
			expect.objectContaining({ kind: 'mask', mime_type: 'image/png', position: 0 }),
			expect.objectContaining({ kind: 'reference', mime_type: 'image/png', position: 0 })
		]);
		expect(state.account).toEqual({
			reserved_bytes: String(RESERVATION_BYTES),
			result_bytes: '0',
			temporary_bytes: String(png.byteLength * 2)
		});
		expect(await storedFiles(storageRoot)).toHaveLength(2);
		expect(fixture.enqueue).toHaveBeenCalledWith(result.job.id);
	});

	it('replays the same key and request without double rows or counters and removes duplicate files', async () => {
		const identity = await createUser();
		const fixture = createService();
		const idempotencyKey = randomUUID();
		const options = { idempotencyKey, mask: png, references: [png] };
		const created = await submit(fixture.service, identity, options);
		const filesBeforeReplay = await storedFiles(storageRoot);

		const replayed = await submit(fixture.service, identity, options);

		expect(replayed).toMatchObject({ disposition: 'replayed', job: { id: created.job.id } });
		const state = await persistedState(identity.userId);
		expect(state.jobs).toHaveLength(1);
		expect(state.inputs).toHaveLength(2);
		expect(state.account).toEqual({
			reserved_bytes: String(RESERVATION_BYTES),
			result_bytes: '0',
			temporary_bytes: String(png.byteLength * 2)
		});
		expect(await storedFiles(storageRoot)).toEqual(filesBeforeReplay);
		expect(fixture.enqueue.mock.calls.map(([jobId]) => jobId)).toEqual([created.job.id, created.job.id]);
	});

	it('copies retained edit inputs into a new retry job and replays it by lineage', async () => {
		const identity = await createUser();
		const fixture = createService();
		const sourceKey = randomUUID();
		const source = await submit(fixture.service, identity, {
			idempotencyKey: sourceKey,
			mask: png,
			references: [png]
		});
		await pool.query(
			`UPDATE image_jobs
			 SET status = 'failed', reservation_bytes = 0, finished_at = now(),
			     error_code = 'TEST_FAILURE', error_message = 'safe'
			 WHERE id = $1`,
			[source.job.id]
		);
		await pool.query(
			"UPDATE job_input_files SET expires_at = now() + interval '24 hours' WHERE job_id = $1",
			[source.job.id]
		);
		await pool.query('UPDATE storage_accounts SET reserved_bytes = 0 WHERE user_id = $1', [
			identity.userId
		]);
		const retryKey = randomUUID();

		const created = await retry(fixture.service, identity, source.job.id, retryKey);
		const replayed = await retry(fixture.service, identity, source.job.id, retryKey);

		expect(created).toMatchObject({ disposition: 'created', job: { status: 'queued' } });
		expect(replayed).toMatchObject({ disposition: 'replayed', job: { id: created.job.id } });
		const state = await persistedState(identity.userId);
		expect(state.jobs).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: source.job.id, retry_of_job_id: null, status: 'failed' }),
				expect.objectContaining({
					id: created.job.id,
					retry_of_job_id: source.job.id,
					status: 'queued'
				})
			])
		);
		expect(state.inputs).toHaveLength(4);
		expect(state.account).toEqual({
			reserved_bytes: String(RESERVATION_BYTES),
			result_bytes: '0',
			temporary_bytes: String(png.byteLength * 4)
		});
		expect(await storedFiles(storageRoot)).toHaveLength(4);
		expect(fixture.enqueue.mock.calls.map(([jobId]) => jobId)).toEqual([
			source.job.id,
			created.job.id,
			created.job.id
		]);

		await expect(retry(fixture.service, identity, source.job.id, sourceKey)).rejects.toMatchObject({
			code: 'IDEMPOTENCY_CONFLICT',
			status: 409
		});
	});

	it('regenerates a succeeded edit through leased input copy while retry remains state-restricted', async () => {
		const identity = await createUser();
		const fixture = createService();
		const source = await submit(fixture.service, identity, {
			mask: png,
			prompt: 'regenerate this product image',
			references: [png]
		});
		await pool.query(
			`UPDATE image_jobs
			 SET status = 'succeeded', reservation_bytes = 0, finished_at = now()
			 WHERE id = $1`,
			[source.job.id]
		);
		await pool.query(
			"UPDATE job_input_files SET expires_at = now() + interval '24 hours' WHERE job_id = $1",
			[source.job.id]
		);
		await pool.query('UPDATE storage_accounts SET reserved_bytes = 0 WHERE user_id = $1', [
			identity.userId
		]);
		await expect(retry(fixture.service, identity, source.job.id)).rejects.toMatchObject({
			code: 'INVALID_JOB_STATE',
			status: 409
		});
		const idempotencyKey = randomUUID();

		const created = await regenerate(fixture.service, identity, source.job.id, idempotencyKey);
		const replayed = await regenerate(fixture.service, identity, source.job.id, idempotencyKey);

		expect(created).toMatchObject({ disposition: 'created', job: { status: 'queued' } });
		expect(replayed).toMatchObject({ disposition: 'replayed', job: { id: created.job.id } });
		const state = await persistedState(identity.userId);
		expect(state.jobs).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: source.job.id, retry_of_job_id: null, status: 'succeeded' }),
				expect.objectContaining({
					id: created.job.id,
					prompt: 'regenerate this product image',
					retry_of_job_id: source.job.id,
					status: 'queued'
				})
			])
		);
		expect(state.inputs).toHaveLength(4);
		expect(state.account).toEqual({
			reserved_bytes: String(RESERVATION_BYTES),
			result_bytes: '0',
			temporary_bytes: String(png.byteLength * 4)
		});
		expect(await storedFiles(storageRoot)).toHaveLength(4);
	});

	it('releases PostgreSQL before copy I/O and lets one durable per-user retry lease win', async () => {
		const identity = await createUser();
		const sourceFixture = createService();
		const source = await submit(sourceFixture.service, identity, { references: [png] });
		const sourceExpiry = new Date(Date.now() + 30_000);
		await makeRetryable(source.job.id, identity.userId, sourceExpiry);

		let signalCopyStarted!: () => void;
		const copyStarted = new Promise<void>((resolve) => {
			signalCopyStarted = resolve;
		});
		let allowCopy!: () => void;
		const copyGate = new Promise<void>((resolve) => {
			allowCopy = resolve;
		});
		let gated = false;
		const gatedStorage: JobSubmissionServiceDependencies['storage'] = {
			delete: (key) => storage.delete(key),
			openRead: (key) => storage.openRead(key),
			putImage: async (options) => {
				if (!gated) {
					gated = true;
					signalCopyStarted();
					await copyGate;
				}
				return storage.putImage(options);
			}
		};
		const retryFixture = createService(undefined, gatedStorage);
		const retryKey = randomUUID();
		const firstRetry = retry(retryFixture.service, identity, source.job.id, retryKey);
		await copyStarted;

		expect(pool.waitingCount).toBe(0);
		expect(pool.idleCount).toBe(pool.totalCount);
		const activeLease = await pool.query<{ count: string }>(
			'SELECT count(*)::text AS count FROM job_input_read_leases WHERE user_id = $1',
			[identity.userId]
		);
		expect(activeLease.rows[0]?.count).toBe('1');
		await expect(retry(retryFixture.service, identity, source.job.id, retryKey)).rejects.toMatchObject({
			code: 'QUEUE_LIMIT_REACHED',
			details: { limit: 1, scope: 'user' },
			status: 429
		});

		const cleanupNow = new Date(sourceExpiry.getTime() + 1);
		const cleanup = new CleanupRepository(pool, () => cleanupNow);
		await expect(cleanup.scheduleDue(10)).resolves.toEqual({ inputs: 0, results: 0 });
		await pool.query(
			`UPDATE job_input_files
			 SET delete_state = 'pending', next_cleanup_at = $2
			 WHERE job_id = $1`,
			[source.job.id, cleanupNow]
		);
		await expect(
			cleanup.claim({ leaseDurationMs: 2_000, leaseId: randomUUID(), limit: 10 })
		).resolves.toEqual([]);
		await pool.query(
			`UPDATE job_input_files
			 SET delete_state = 'active', next_cleanup_at = NULL
			 WHERE job_id = $1`,
			[source.job.id]
		);

		allowCopy();
		const created = await firstRetry;
		const replayed = await retry(retryFixture.service, identity, source.job.id, retryKey);
		expect(created).toMatchObject({ disposition: 'created', job: { status: 'queued' } });
		expect(replayed).toMatchObject({ disposition: 'replayed', job: { id: created.job.id } });
		const state = await persistedState(identity.userId);
		expect(state.jobs).toHaveLength(2);
		expect(state.account).toEqual({
			reserved_bytes: String(RESERVATION_BYTES),
			result_bytes: '0',
			temporary_bytes: String(png.byteLength * 2)
		});
		const releasedLease = await pool.query<{ count: string }>(
			'SELECT count(*)::text AS count FROM job_input_read_leases WHERE user_id = $1',
			[identity.userId]
		);
		expect(releasedLease.rows[0]?.count).toBe('0');
	});

	it('rejects a retry when cleanup locks and transitions the source input first', async () => {
		const identity = await createUser();
		const fixture = createService();
		const source = await submit(fixture.service, identity, { references: [png] });
		await makeRetryable(source.job.id, identity.userId, new Date(Date.now() + 60_000));
		const cleanupClient = await pool.connect();
		try {
			await cleanupClient.query('BEGIN');
			await cleanupClient.query('SELECT id FROM job_input_files WHERE job_id = $1 FOR UPDATE', [
				source.job.id
			]);
			const leasePromise = repository.acquireRetrySourceLease({
				idempotencyKey: randomUUID(),
				leaseDurationMs: 120_000,
				leaseId: randomUUID(),
				sourceCopyPurpose: 'retry',
				sourceJobId: source.job.id,
				userId: identity.userId
			});
			const state = await Promise.race([
				leasePromise.then(
					() => 'settled',
					() => 'settled'
				),
				new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 20))
			]);
			expect(state).toBe('waiting');
			await cleanupClient.query(
				`UPDATE job_input_files
				 SET delete_state = 'pending', next_cleanup_at = now()
				 WHERE job_id = $1`,
				[source.job.id]
			);
			await cleanupClient.query('COMMIT');
			await expect(leasePromise).rejects.toMatchObject({ code: 'RETRY_INPUTS_UNAVAILABLE' });
		} finally {
			try {
				await cleanupClient.query('ROLLBACK');
			} catch {
				// The committed test transaction is already closed.
			}
			cleanupClient.release();
		}
		const leases = await pool.query<{ count: string }>(
			'SELECT count(*)::text AS count FROM job_input_read_leases WHERE user_id = $1',
			[identity.userId]
		);
		expect(leases.rows[0]?.count).toBe('0');
	});

	it('starts a full lease duration after a blocking input lock is released', async () => {
		const identity = await createUser();
		const source = await submit(createService().service, identity, { references: [png] });
		let leaseNow = new Date('2026-07-17T13:30:00.000Z');
		await makeRetryable(
			source.job.id,
			identity.userId,
			new Date('2026-07-17T13:30:10.000Z')
		);
		const delayedRepository = new SubmissionRepository(pool, () => new Date(leaseNow));
		const blockingClient = await pool.connect();
		try {
			await blockingClient.query('BEGIN');
			await blockingClient.query('SELECT id FROM job_input_files WHERE job_id = $1 FOR UPDATE', [
				source.job.id
			]);
			const acquiring = delayedRepository.acquireRetrySourceLease({
				idempotencyKey: randomUUID(),
				leaseDurationMs: 1_000,
				leaseId: randomUUID(),
				sourceCopyPurpose: 'retry',
				sourceJobId: source.job.id,
				userId: identity.userId
			});
			await new Promise((resolve) => setTimeout(resolve, 20));
			leaseNow = new Date('2026-07-17T13:30:02.000Z');
			await blockingClient.query('COMMIT');
			const acquired = await acquiring;
			if (acquired.kind !== 'lease') throw new Error('unexpected retry replay');
			expect(acquired.lease.expiresAt).toEqual(new Date('2026-07-17T13:30:03.000Z'));
			const barrier = await pool.query<{ retry_read_lease_expires_at: Date }>(
				'SELECT retry_read_lease_expires_at FROM job_input_files WHERE job_id = $1',
				[source.job.id]
			);
			expect(barrier.rows[0]?.retry_read_lease_expires_at).toEqual(
				new Date('2026-07-17T13:30:03.000Z')
			);
		} finally {
			try {
				await blockingClient.query('ROLLBACK');
			} catch {
				// The committed test transaction is already closed.
			}
			blockingClient.release();
		}
	});

	it('reclaims a crashed retry lease at expiry and prunes it in a bounded batch', async () => {
		const identity = await createUser();
		const fixture = createService();
		const source = await submit(fixture.service, identity, { references: [png] });
		const leaseStart = new Date('2026-07-17T13:00:00.000Z');
		const sourceExpiry = new Date(leaseStart.getTime() + 500);
		await makeRetryable(source.job.id, identity.userId, sourceExpiry);
		const leaseRepository = new SubmissionRepository(pool, () => new Date(leaseStart));
		await leaseRepository.acquireRetrySourceLease({
			idempotencyKey: randomUUID(),
			leaseDurationMs: 1_000,
			leaseId: randomUUID(),
			sourceCopyPurpose: 'retry',
			sourceJobId: source.job.id,
			userId: identity.userId
		});

		let cleanupNow = new Date(sourceExpiry);
		let cleanup = new CleanupRepository(pool, () => new Date(cleanupNow));
		await expect(cleanup.scheduleDue(10)).resolves.toEqual({ inputs: 0, results: 0 });
		cleanupNow = new Date(leaseStart.getTime() + 1_000);
		cleanup = new CleanupRepository(pool, () => new Date(cleanupNow));
		await expect(cleanup.pruneExpiredRetrySourceLeases(1)).resolves.toBe(1);
		await expect(cleanup.scheduleDue(10)).resolves.toEqual({ inputs: 1, results: 0 });
		const claims = await cleanup.claim({ leaseDurationMs: 2_000, leaseId: randomUUID(), limit: 10 });
		expect(claims).toEqual([
			expect.objectContaining({ id: expect.any(String), jobId: source.job.id, kind: 'input' })
		]);
	});

	it('enforces the global two-copy gate across repository instances and recovers on release and expiry', async () => {
		const identities = await Promise.all([createUser(), createUser(), createUser(), createUser()]);
		const sources: Awaited<ReturnType<typeof submit>>[] = [];
		for (const identity of identities) {
			const source = await submit(createService().service, identity, { references: [png] });
			await makeRetryable(source.job.id, identity.userId, new Date('2026-07-17T14:10:00.000Z'));
			sources.push(source);
		}
		let leaseNow = new Date('2026-07-17T14:00:00.000Z');
		const repositories = identities.map(
			() => new SubmissionRepository(pool, () => new Date(leaseNow))
		);
		const acquire = (index: number) =>
			repositories[index]!.acquireRetrySourceLease({
				idempotencyKey: randomUUID(),
				leaseDurationMs: 1_000,
				leaseId: randomUUID(),
				sourceCopyPurpose: 'retry',
				sourceJobId: sources[index]!.job.id,
				userId: identities[index]!.userId
			});

		const first = await acquire(0);
		if (first.kind !== 'lease') throw new Error('unexpected retry replay');
		await acquire(1);
		await expect(acquire(2)).rejects.toMatchObject({
			code: 'RETRY_COPY_BUSY',
			details: { limit: 2, scope: 'global' }
		});
		await repositories[0]!.releaseRetrySourceLease({
			leaseId: first.lease.leaseId,
			sourceCopyPurpose: 'retry',
			sourceJobId: sources[0]!.job.id,
			userId: identities[0]!.userId
		});
		await acquire(2);
		await expect(acquire(3)).rejects.toMatchObject({ code: 'RETRY_COPY_BUSY' });

		leaseNow = new Date('2026-07-17T14:00:01.000Z');
		await expect(acquire(3)).resolves.toMatchObject({
			kind: 'lease',
			lease: { source: { id: sources[3]!.job.id } }
		});
		const active = await pool.query<{ count: string }>(
			'SELECT count(*)::text AS count FROM job_input_read_leases WHERE expires_at > $1',
			[leaseNow]
		);
		expect(active.rows[0]?.count).toBe('1');
	});

	it('serializes global admission against a renewal of an apparently expired lease', async () => {
		const identities = await Promise.all([createUser(), createUser(), createUser()]);
		const sources: Awaited<ReturnType<typeof submit>>[] = [];
		for (const identity of identities) {
			const source = await submit(createService().service, identity, { references: [png] });
			await makeRetryable(source.job.id, identity.userId, new Date('2026-07-17T15:30:00.000Z'));
			sources.push(source);
		}
		let leaseNow = new Date('2026-07-17T15:00:00.000Z');
		const repositories = identities.map(
			() => new SubmissionRepository(pool, () => new Date(leaseNow))
		);
		const first = await repositories[0]!.acquireRetrySourceLease({
			idempotencyKey: randomUUID(),
			leaseDurationMs: 1_000,
			leaseId: randomUUID(),
			sourceCopyPurpose: 'retry',
			sourceJobId: sources[0]!.job.id,
			userId: identities[0]!.userId
		});
		if (first.kind !== 'lease') throw new Error('unexpected retry replay');
		await repositories[1]!.acquireRetrySourceLease({
			idempotencyKey: randomUUID(),
			leaseDurationMs: 10_000,
			leaseId: randomUUID(),
			sourceCopyPurpose: 'retry',
			sourceJobId: sources[1]!.job.id,
			userId: identities[1]!.userId
		});

		const renewClient = await pool.connect();
		try {
			await renewClient.query('BEGIN');
			await renewClient.query(
				'UPDATE job_input_read_leases SET expires_at = $2 WHERE lease_id = $1',
				[first.lease.leaseId, new Date('2026-07-17T15:00:20.000Z')]
			);
			leaseNow = new Date('2026-07-17T15:00:01.000Z');
			const third = repositories[2]!.acquireRetrySourceLease({
				idempotencyKey: randomUUID(),
				leaseDurationMs: 1_000,
				leaseId: randomUUID(),
				sourceCopyPurpose: 'retry',
				sourceJobId: sources[2]!.job.id,
				userId: identities[2]!.userId
			});
			const state = await Promise.race([
				third.then(
					() => 'settled',
					() => 'settled'
				),
				new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 20))
			]);
			expect(state).toBe('waiting');
			await renewClient.query('COMMIT');
			await expect(third).rejects.toMatchObject({
				code: 'RETRY_COPY_BUSY',
				details: { limit: 2, scope: 'global' }
			});
		} finally {
			try {
				await renewClient.query('ROLLBACK');
			} catch {
				// The committed test transaction is already closed.
			}
			renewClient.release();
		}
	});

	it('revalidates changed admission policy after copy and removes the staged retry input', async () => {
		const identity = await createUser();
		const source = await submit(createService().service, identity, { references: [png] });
		await makeRetryable(source.job.id, identity.userId, new Date(Date.now() + 60_000));
		let signalCopyStarted!: () => void;
		const copyStarted = new Promise<void>((resolve) => {
			signalCopyStarted = resolve;
		});
		let allowCopy!: () => void;
		const copyGate = new Promise<void>((resolve) => {
			allowCopy = resolve;
		});
		const gatedStorage: JobSubmissionServiceDependencies['storage'] = {
			delete: (key) => storage.delete(key),
			openRead: (key) => storage.openRead(key),
			putImage: async (options) => {
				signalCopyStarted();
				await copyGate;
				return storage.putImage(options);
			}
		};
		const retryPromise = retry(createService(undefined, gatedStorage).service, identity, source.job.id);
		await copyStarted;
		await pool.query(
			"UPDATE app_settings SET value = 'true'::jsonb WHERE key = 'generation_service_paused'"
		);
		allowCopy();
		await expect(retryPromise).rejects.toMatchObject({ code: 'SERVICE_PAUSED', status: 503 });
		await pool.query(
			"UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'generation_service_paused'"
		);

		const state = await persistedState(identity.userId);
		expect(state.jobs).toHaveLength(1);
		expect(state.inputs).toHaveLength(1);
		expect(state.account).toEqual({
			reserved_bytes: '0',
			result_bytes: '0',
			temporary_bytes: String(png.byteLength)
		});
		expect(await storedFiles(storageRoot)).toHaveLength(1);
		const leases = await pool.query<{ count: string }>(
			'SELECT count(*)::text AS count FROM job_input_read_leases WHERE user_id = $1',
			[identity.userId]
		);
		expect(leases.rows[0]?.count).toBe('0');
	});

	it('conflicts when one idempotency key is reused across different retry sources', async () => {
		const identity = await createUser();
		const fixture = createService();
		const firstSource = await submit(fixture.service, identity, { references: [png] });
		const secondSource = await submit(fixture.service, identity, { references: [png] });
		const expiry = new Date(Date.now() + 60_000);
		await makeRetryable(firstSource.job.id, identity.userId, expiry);
		await makeRetryable(secondSource.job.id, identity.userId, expiry);
		const retryKey = randomUUID();

		await expect(retry(fixture.service, identity, firstSource.job.id, retryKey)).resolves.toMatchObject({
			disposition: 'created'
		});
		await expect(retry(fixture.service, identity, secondSource.job.id, retryKey)).rejects.toMatchObject({
			code: 'IDEMPOTENCY_CONFLICT',
			status: 409
		});

		const state = await persistedState(identity.userId);
		expect(state.jobs.filter((job) => job.retry_of_job_id !== null)).toHaveLength(1);
		expect(state.account?.reserved_bytes).toBe(String(RESERVATION_BYTES));
	});

	it('resolves a committed retry whose COMMIT acknowledgement is lost', async () => {
		const identity = await createUser();
		const source = await submit(createService().service, identity, { references: [png] });
		await makeRetryable(source.job.id, identity.userId, new Date(Date.now() + 60_000));
		const fault = submissionCommitFaultPool('commit');
		const uncertainRepository = new SubmissionRepository(fault.database);
		const retryKey = randomUUID();

		const result = await retry(
			createService(undefined, storage, uncertainRepository).service,
			identity,
			source.job.id,
			retryKey
		);
		await fault.finished;

		expect(result).toMatchObject({ disposition: 'created', job: { status: 'queued' } });
		const state = await persistedState(identity.userId);
		expect(state.jobs).toHaveLength(2);
		expect(state.inputs).toHaveLength(2);
		expect(state.account).toEqual({
			reserved_bytes: String(RESERVATION_BYTES),
			result_bytes: '0',
			temporary_bytes: String(png.byteLength * 2)
		});
		expect(await storedFiles(storageRoot)).toHaveLength(2);
	});

	it('retains the copied input when the lost-COMMIT transaction actually rolls back', async () => {
		const identity = await createUser();
		const source = await submit(createService().service, identity, { references: [png] });
		await makeRetryable(source.job.id, identity.userId, new Date(Date.now() + 60_000));
		const fault = submissionCommitFaultPool('rollback');
		const uncertainRepository = new SubmissionRepository(fault.database);

		try {
			await expect(
				retry(
					createService(undefined, storage, uncertainRepository).service,
					identity,
					source.job.id
				)
			).rejects.toMatchObject({ code: 'SUBMISSION_OUTCOME_UNKNOWN', status: 503 });
		} finally {
			await fault.finished;
		}

		const state = await persistedState(identity.userId);
		expect(state.jobs).toHaveLength(1);
		expect(state.inputs).toHaveLength(1);
		expect(state.account).toEqual({
			reserved_bytes: '0',
			result_bytes: '0',
			temporary_bytes: String(png.byteLength)
		});
		// The unreferenced copy is intentionally retained for the orphan sweeper.
		expect(await storedFiles(storageRoot)).toHaveLength(2);
	});

	it('retains a durably committed retry when commit resolution is unavailable', async () => {
		const identity = await createUser();
		const source = await submit(createService().service, identity, { references: [png] });
		await makeRetryable(source.job.id, identity.userId, new Date(Date.now() + 60_000));
		const fault = submissionCommitFaultPool('resolution-unavailable');
		const uncertainRepository = new SubmissionRepository(fault.database);
		const retryKey = randomUUID();

		await expect(
			retry(
				createService(undefined, storage, uncertainRepository).service,
				identity,
				source.job.id,
				retryKey
			)
		).rejects.toMatchObject({ code: 'SUBMISSION_OUTCOME_UNKNOWN', status: 503 });
		await fault.finished;

		const committed = await persistedState(identity.userId);
		expect(committed.jobs).toHaveLength(2);
		expect(committed.inputs).toHaveLength(2);
		expect(committed.account?.reserved_bytes).toBe(String(RESERVATION_BYTES));
		expect(await storedFiles(storageRoot)).toHaveLength(2);
		await expect(retry(createService().service, identity, source.job.id, retryKey)).resolves.toMatchObject({
			disposition: 'replayed'
		});
		expect(await storedFiles(storageRoot)).toHaveLength(2);
	});

	it('rejects foreign and already-cleaning retry sources without file or quota side effects', async () => {
		const owner = await createUser();
		const other = await createUser();
		const fixture = createService();
		const source = await submit(fixture.service, owner, { references: [png] });
		await pool.query(
			`UPDATE image_jobs SET status = 'failed', reservation_bytes = 0, finished_at = now()
			 WHERE id = $1`,
			[source.job.id]
		);
		await pool.query(
			"UPDATE job_input_files SET expires_at = now() + interval '24 hours' WHERE job_id = $1",
			[source.job.id]
		);
		await pool.query('UPDATE storage_accounts SET reserved_bytes = 0 WHERE user_id = $1', [owner.userId]);
		const filesBefore = await storedFiles(storageRoot);

		await expect(retry(fixture.service, other, source.job.id)).rejects.toMatchObject({
			code: 'RESOURCE_NOT_FOUND',
			status: 404
		});
		await pool.query(
			`UPDATE job_input_files
			 SET delete_state = 'pending', next_cleanup_at = now()
			 WHERE job_id = $1`,
			[source.job.id]
		);
		await expect(retry(fixture.service, owner, source.job.id)).rejects.toMatchObject({
			code: 'RETRY_INPUTS_UNAVAILABLE',
			status: 409
		});

		expect(await storedFiles(storageRoot)).toEqual(filesBefore);
		const ownerState = await persistedState(owner.userId);
		expect(ownerState.jobs).toHaveLength(1);
		expect(ownerState.account?.reserved_bytes).toBe('0');
		const otherState = await persistedState(other.userId);
		expect(otherState.jobs).toEqual([]);
	});

	it('rejects a changed prompt for the same key without an orphan final file', async () => {
		const identity = await createUser();
		const fixture = createService();
		const idempotencyKey = randomUUID();
		await submit(fixture.service, identity, {
			idempotencyKey,
			prompt: 'first prompt',
			references: [png]
		});
		const filesBeforeConflict = await storedFiles(storageRoot);

		await expect(
			submit(fixture.service, identity, {
				idempotencyKey,
				prompt: 'changed prompt',
				references: [png]
			})
		).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
		const state = await persistedState(identity.userId);
		expect(state.jobs).toHaveLength(1);
		expect(state.inputs).toHaveLength(1);
		expect(state.account).toEqual({
			reserved_bytes: String(RESERVATION_BYTES),
			result_bytes: '0',
			temporary_bytes: String(png.byteLength)
		});
		expect(await storedFiles(storageRoot)).toEqual(filesBeforeConflict);
		expect(fixture.enqueue).toHaveBeenCalledTimes(1);
	});

	it('replaces a credential-shaped filename before writing input metadata to PostgreSQL', async () => {
		const identity = await createUser();
		const fixture = createService();
		const canary = 'sk-canary-raw-key-1234567890.png';

		await submit(fixture.service, identity, {
			referenceNames: [canary],
			references: [png]
		});

		const names = await pool.query<{ original_name: string }>(
			'SELECT original_name FROM job_input_files WHERE user_id = $1',
			[identity.userId]
		);
		expect(names.rows).toEqual([{ original_name: 'reference-1.png' }]);
		expect(JSON.stringify(names.rows)).not.toContain('sk-canary-raw-key');
	});

	it('rejects a credential-shaped prompt before PostgreSQL, quota, file or queue side effects', async () => {
		const identity = await createUser();
		const fixture = createService();
		const canary = 'sk-canary-raw-key-1234567890';

		await expect(
			submit(fixture.service, identity, {
				prompt: `render ${canary} as visible text`,
				references: [png]
			})
		).rejects.toMatchObject({ code: 'INVALID_REQUEST', status: 400 });
		await expectZeroSideEffects(identity);
		expect(fixture.enqueue).not.toHaveBeenCalled();
		expect(JSON.stringify(fixture.logger.warn.mock.calls)).not.toContain(canary);
	});

	it.each([
		{
			code: 'INVALID_IMAGE',
			name: 'forged image/png bytes',
			options: { references: [Buffer.from('not an image')] }
		},
		{
			code: 'INVALID_IMAGE',
			name: 'a JPEG mask',
			options: { mask: () => jpeg, references: [() => png] }
		},
		{
			code: 'INVALID_PARAMETER_COMBINATION',
			name: 'a mask without a reference',
			options: { mask: () => png }
		}
	])('rejects $name with zero database, file, quota and enqueue side effects', async (testCase) => {
		const identity = await createUser();
		const fixture = createService();
		const references = testCase.options.references?.map((value) =>
			typeof value === 'function' ? value() : value
		);
		const mask = typeof testCase.options.mask === 'function' ? testCase.options.mask() : testCase.options.mask;

		await expect(
			submit(fixture.service, identity, { mask, references })
		).rejects.toMatchObject({ code: testCase.code });
		await expectZeroSideEffects(identity);
		expect(fixture.enqueue).not.toHaveBeenCalled();
	});

	it('keeps a committed queued job accepted when enqueue throws', async () => {
		const identity = await createUser();
		const fixture = createService(new Error('redis enqueue canary'));

		const result = await submit(fixture.service, identity);

		expect(result).toMatchObject({ disposition: 'created', job: { status: 'queued' } });
		const state = await persistedState(identity.userId);
		expect(state.jobs).toEqual([
			expect.objectContaining({ id: result.job.id, mode: 'generation', status: 'queued' })
		]);
		expect(state.inputs).toEqual([]);
		expect(state.account).toEqual({
			reserved_bytes: String(RESERVATION_BYTES),
			result_bytes: '0',
			temporary_bytes: '0'
		});
		expect(fixture.logger.warn).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'job.enqueue_deferred', job_id: result.job.id }),
			'Image job enqueue deferred to reconciliation'
		);
		expect(await storedFiles(storageRoot)).toEqual([]);
	});
});
