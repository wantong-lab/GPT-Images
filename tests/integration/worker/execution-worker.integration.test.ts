import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import type Redis from 'ioredis';
import type { Pool, PoolClient } from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { closeDbPool, createDbPool, runMigrations } from '$lib/server/db';
import { ExecutionRepository } from '$lib/server/jobs/execution-repository';
import { ImageExecutionService } from '$lib/server/jobs/execution-service';
import { NewApiImageClient } from '$lib/server/new-api/image-client';
import type { WorkerTokenKeyInput } from '$lib/server/new-api/worker-client';
import { closeRedisConnection, createRedisConnection } from '$lib/server/queue/connection';
import {
	closeImageGenerationQueue,
	createImageGenerationQueue,
	enqueueImageGenerationJob,
	type ImageGenerationQueue
} from '$lib/server/queue/queue';
import {
	closeWorkerRedisConnection,
	createWorkerRedisConnection
} from '$lib/server/queue/worker-connection';
import {
	createImageGenerationWorker,
	type ImageGenerationProcessor,
	type ManagedImageGenerationWorker
} from '$lib/server/queue/worker';
import { FileStorage } from '$lib/server/storage';
import { createVersionedImageProcessor } from '$lib/server/worker/runtime';
import { setTestIntegrationAvailable } from '../jobs/integration-gate-fixture';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const testRedisUrl = process.env.TEST_REDIS_URL;
const model = 'worker-integration-model';
const tokenId = 7;
const databaseGuardName = 'gpt-images:tests:worker-integration:exclusive';
const redisGuardKey = 'gpt-images:tests:worker-integration:exclusive';
const teardownTimeoutMs = 5_000;

interface SettingRow {
	key: string;
	value: unknown;
}

async function waitFor<T>(read: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await read();
		if (value !== undefined) return value;
		if (Date.now() >= deadline) throw new Error('Timed out waiting for the image Worker');
		await delay(50);
	}
}

async function withTimeout<T>(operation: Promise<T>, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			operation,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error(message)), teardownTimeoutMs);
			})
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function redisClientField(line: string, field: string): string | undefined {
	return line
		.split(' ')
		.find((part) => part.startsWith(`${field}=`))
		?.slice(field.length + 1);
}

describe('BullMQ processor integration with dedicated PostgreSQL and Redis', () => {
	it('requires TEST_DATABASE_URL and TEST_REDIS_URL; the Worker integration never silently skips', () => {
		if (!testDatabaseUrl || !testRedisUrl) {
			throw new Error('TEST_DATABASE_URL and TEST_REDIS_URL are required for image Worker integration tests');
		}
	});

	if (!testDatabaseUrl || !testRedisUrl) return;

	let pool: Pool;
	let databaseGuardClient: PoolClient | undefined;
	let databaseGuardHeld = false;
	let producerConnection: Redis | undefined;
	let workerConnection: Redis | undefined;
	let redisGuardToken: string | undefined;
	let redisGuardHeld = false;
	let queue: ImageGenerationQueue | undefined;
	let worker: ManagedImageGenerationWorker | undefined;
	let execution: ImageExecutionService | undefined;
	let activeProcessor: Promise<void> | undefined;
	let storageRoot: string | undefined;
	let originalSettings = new Map<string, unknown>();
	let userId: string | undefined;
	let jobId: string | undefined;

	async function setSetting(key: string, value: unknown): Promise<void> {
		await pool.query('UPDATE app_settings SET value = $2::jsonb WHERE key = $1', [key, JSON.stringify(value)]);
	}

	beforeAll(async () => {
		const resourceIdentity = randomUUID();
		pool = createDbPool(testDatabaseUrl, {
			application_name: `worker-it-${resourceIdentity}`,
			max: 8
		});
		databaseGuardClient = await pool.connect();
		const databaseGuard = await databaseGuardClient.query<{ acquired: boolean }>(
			'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired',
			[databaseGuardName]
		);
		if (!databaseGuard.rows[0]?.acquired) {
			databaseGuardClient.release();
			databaseGuardClient = undefined;
			throw new Error('TEST_DATABASE_URL is already owned by another Worker integration run');
		}
		databaseGuardHeld = true;
		await runMigrations(pool, { migrationsDir: 'migrations' });

		const sharedDatabaseClients = await databaseGuardClient.query<{ count: number }>(
			`SELECT count(*)::int AS count
			 FROM pg_stat_activity
			 WHERE datname = current_database()
			   AND backend_type = 'client backend'
			   AND application_name <> current_setting('application_name')`
		);
		if ((sharedDatabaseClients.rows[0]?.count ?? 0) > 0) {
			throw new Error('TEST_DATABASE_URL has clients outside this Worker integration run');
		}
		const occupiedTables = await databaseGuardClient.query<{ table_name: string }>(
			`SELECT table_name
			 FROM (
			   SELECT 'user_profiles' AS table_name, count(*) AS row_count FROM user_profiles
			   UNION ALL SELECT 'user_sessions', count(*) FROM user_sessions
			   UNION ALL SELECT 'session_binding_revocations', count(*) FROM session_binding_revocations
			   UNION ALL SELECT 'model_capabilities', count(*) FROM model_capabilities
			   UNION ALL SELECT 'user_storage_quotas', count(*) FROM user_storage_quotas
			   UNION ALL SELECT 'storage_accounts', count(*) FROM storage_accounts
			   UNION ALL SELECT 'image_jobs', count(*) FROM image_jobs
			   UNION ALL SELECT 'job_attempts', count(*) FROM job_attempts
			   UNION ALL SELECT 'job_input_files', count(*) FROM job_input_files
			   UNION ALL SELECT 'generated_images', count(*) FROM generated_images
			   UNION ALL SELECT 'job_billing_records', count(*) FROM job_billing_records
			   UNION ALL SELECT 'audit_logs', count(*) FROM audit_logs
			 ) AS occupancy
			 WHERE row_count > 0`
		);
		if (occupiedTables.rows.length > 0) {
			throw new Error(
				`TEST_DATABASE_URL contains application rows in ${occupiedTables.rows.map((row) => row.table_name).join(', ')}`
			);
		}

		const settings = await pool.query<SettingRow>(
			`SELECT key, value
			 FROM app_settings
			 WHERE key = ANY($1::text[])`,
			[[
				'generation_service_paused',
				'new_api_internal_url',
				'per_user_running_limit',
				'retention_days',
				'worker_concurrency'
			]]
		);
		originalSettings = new Map(settings.rows.map((row) => [row.key, row.value]));
		await setSetting('generation_service_paused', false);
		await setSetting('new_api_internal_url', 'http://new-api-internal:3000');
		await setSetting('per_user_running_limit', 1);
		await setSetting('retention_days', 0);
		await setSetting('worker_concurrency', 4);
		await setTestIntegrationAvailable(pool);

		storageRoot = await mkdtemp(join(tmpdir(), 'gpt-images-worker-integration-'));
		await chmod(storageRoot, 0o700);
		producerConnection = createRedisConnection(testRedisUrl, {
			connectionName: `worker-it-${resourceIdentity}`
		});
		await producerConnection.connect();
		redisGuardToken = randomUUID();
		const redisGuard = await producerConnection.set(
			redisGuardKey,
			redisGuardToken,
			'PX',
			600_000,
			'NX'
		);
		if (redisGuard !== 'OK') {
			throw new Error('TEST_REDIS_URL is already owned by another Worker integration run');
		}
		redisGuardHeld = true;
		if ((await producerConnection.dbsize()) !== 1) {
			throw new Error('TEST_REDIS_URL must select an empty Redis database');
		}
		const ownRedisClientId = String(await producerConnection.call('CLIENT', 'ID'));
		const redisClients = String(await producerConnection.call('CLIENT', 'LIST'))
			.trim()
			.split('\n')
			.filter(Boolean);
		const ownRedisClient = redisClients.find(
			(line) => redisClientField(line, 'id') === ownRedisClientId
		);
		const selectedRedisDatabase = ownRedisClient && redisClientField(ownRedisClient, 'db');
		if (selectedRedisDatabase === undefined) {
			throw new Error('TEST_REDIS_URL client identity could not be verified');
		}
		if (
			redisClients.some(
				(line) =>
					redisClientField(line, 'id') !== ownRedisClientId &&
					redisClientField(line, 'db') === selectedRedisDatabase
			)
		) {
			throw new Error('TEST_REDIS_URL has clients outside this Worker integration run');
		}
		workerConnection = createWorkerRedisConnection(testRedisUrl, {
			connectionName: `worker-it-${resourceIdentity}-consumer`
		});
		queue = createImageGenerationQueue(producerConnection);
		await queue.setGlobalConcurrency(4);
	});

	afterAll(async () => {
		const failures: Error[] = [];
		const cleanup = async <T>(step: string, operation: () => T | Promise<T>): Promise<boolean> => {
			try {
				await operation();
				return true;
			} catch (error) {
				failures.push(new Error(`Worker integration teardown step failed: ${step}`, { cause: error }));
				return false;
			}
		};

		let processorQuiesced = activeProcessor === undefined;
		if (worker) {
			const paused = await cleanup('pause consumer', () =>
				withTimeout(worker!.worker.pause(true), 'Timed out while pausing the Worker consumer')
			);
			const activeQueueDrained =
				paused && queue
					? await cleanup('wait for active queue job', () =>
							waitFor(
								async () => ((await queue!.getActiveCount()) === 0 ? true : undefined),
								teardownTimeoutMs
							)
						)
					: paused;

			if (paused && activeQueueDrained) {
				processorQuiesced = await cleanup('wait for active processor', () =>
					withTimeout(
						activeProcessor ?? Promise.resolve(),
						'Timed out waiting for the active Worker processor'
					)
				);
				await cleanup('gracefully stop consumer', () =>
					withTimeout(worker!.stop(false), 'Timed out while gracefully stopping the Worker')
				);
			} else {
				await cleanup('abort active execution', () => execution?.abortAll());
				await cleanup('force stop consumer', () =>
					withTimeout(worker!.stop(true), 'Timed out while force-stopping the Worker')
				);
				processorQuiesced = await cleanup('wait for aborted processor', () =>
					withTimeout(
						activeProcessor ?? Promise.resolve(),
						'Timed out waiting for the aborted Worker processor'
					)
				);
			}
		}

		if (processorQuiesced) {
			if (queue && jobId) {
				await cleanup('remove BullMQ job', () => queue!.remove(jobId!));
			}
			if (queue) await cleanup('obliterate BullMQ queue', () => queue!.obliterate());
			if (queue) {
				await cleanup('close BullMQ queue', () => closeImageGenerationQueue(queue));
			}
			if (workerConnection) {
				await cleanup('close Worker Redis connection', () =>
					closeWorkerRedisConnection(workerConnection!)
				);
			}

			if (pool) {
				if (jobId) {
					await cleanup('delete billing records', () =>
						pool.query('DELETE FROM job_billing_records WHERE job_id = $1', [jobId])
					);
					await cleanup('delete generated images', () =>
						pool.query('DELETE FROM generated_images WHERE job_id = $1', [jobId])
					);
					await cleanup('delete job attempts', () =>
						pool.query('DELETE FROM job_attempts WHERE job_id = $1', [jobId])
					);
					await cleanup('delete job inputs', () =>
						pool.query('DELETE FROM job_input_files WHERE job_id = $1', [jobId])
					);
					await cleanup('delete image job', () =>
						pool.query('DELETE FROM image_jobs WHERE id = $1', [jobId])
					);
				}
				if (userId) {
					await cleanup('delete user quota', () =>
						pool.query('DELETE FROM user_storage_quotas WHERE user_id = $1', [userId])
					);
					await cleanup('delete storage account', () =>
						pool.query('DELETE FROM storage_accounts WHERE user_id = $1', [userId])
					);
					await cleanup('delete user profile', () =>
						pool.query('DELETE FROM user_profiles WHERE id = $1', [userId])
					);
				}
				for (const [key, value] of originalSettings) {
					await cleanup(`restore setting ${key}`, () => setSetting(key, value));
				}
			}
			if (storageRoot) {
				await cleanup('remove temporary storage', () =>
					rm(storageRoot!, { force: true, recursive: true })
				);
			}
		} else {
			failures.push(
				new Error('Worker processor did not settle; destructive database and file cleanup was skipped')
			);
		}

		if (processorQuiesced && databaseGuardClient && databaseGuardHeld) {
			await cleanup('release PostgreSQL guard', async () => {
				const result = await databaseGuardClient!.query<{ released: boolean }>(
					'SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS released',
					[databaseGuardName]
				);
				if (!result.rows[0]?.released) throw new Error('PostgreSQL guard was not held');
				databaseGuardHeld = false;
			});
		}
		if (processorQuiesced && databaseGuardClient) {
			await cleanup('release PostgreSQL guard client', () => {
				databaseGuardClient!.release(databaseGuardHeld);
				databaseGuardClient = undefined;
			});
		}
		if (processorQuiesced && pool) {
			await cleanup('close PostgreSQL pool', () => closeDbPool(pool));
		}

		if (processorQuiesced && producerConnection && redisGuardHeld && redisGuardToken) {
			await cleanup('release Redis guard', async () => {
				const released = await producerConnection!.eval(
					"if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
					1,
					redisGuardKey,
					redisGuardToken!
				);
				if (released !== 1) throw new Error('Redis guard was not held');
				redisGuardHeld = false;
			});
		}
		if (processorQuiesced && producerConnection) {
			await cleanup('close producer Redis connection', () =>
				closeRedisConnection(producerConnection!)
			);
		}

		if (failures.length > 0) {
			throw new AggregateError(failures, 'Worker integration teardown did not complete cleanly');
		}
	});

	it('executes one queued job without persisting its raw Key', async () => {
		userId = randomUUID();
		jobId = randomUUID();
		const newApiUserId = Date.now() * 1_000 + Math.floor(Math.random() * 1_000);
		const reservationBytes = 1024 * 1024;
		const rawKey = `sk-worker-canary-${randomUUID()}`;
		const outputBytes = await sharp({
			create: {
				background: { alpha: 1, b: 30, g: 20, r: 10 },
				channels: 4,
				height: 2,
				width: 2
			}
		})
			.png()
			.toBuffer();
		const outputBase64 = outputBytes.toString('base64');

		await pool.query(
			`INSERT INTO user_profiles
			 (id, new_api_user_id, username, role, status, last_verified_at)
			 VALUES ($1, $2, $3, 1, 1, now())`,
			[userId, newApiUserId, `worker-${userId}`]
		);
		await pool.query(
			`INSERT INTO storage_accounts (user_id, reserved_bytes)
			 VALUES ($1, $2)`,
			[userId, reservationBytes]
		);
		await pool.query(
			`INSERT INTO image_jobs
			 (id, user_id, token_id, mode, status, prompt, model, params, requested_outputs,
			  reservation_bytes, idempotency_key, request_fingerprint, created_at, updated_at)
			 VALUES ($1, $2, $3, 'generation', 'queued', 'draw a durable integration image',
			         $4, $5::jsonb, 1, $6, $7, $8, now(), now())`,
			[
				jobId,
				userId,
				tokenId,
				model,
				JSON.stringify({ output_format: 'png' }),
				reservationBytes,
				randomUUID(),
				Buffer.alloc(32, 0x5a)
			]
		);

		let relayCalls = 0;
		const imageClient = new NewApiImageClient({
			resolver: async () => [{ address: '10.20.0.9', family: 4 as const }],
			transport: async (request) => {
				relayCalls += 1;
				expect(request.headers.Authorization).toBe(`Bearer ${rawKey}`);
				expect(request.headers['X-Image-Job-Id']).toBe(jobId);
				expect(request.headers['X-Image-Attempt-Id']).toMatch(/^[0-9a-f-]{36}$/);
				expect(request.headers['X-Image-Request-Id']).toMatch(/^img_[0-9a-f-]{36}$/);
				const relayBodyText = Buffer.from(request.body as Uint8Array).toString('utf8');
				expect(relayBodyText).not.toContain(rawKey);
				expect(JSON.parse(relayBodyText)).toMatchObject({
					moderation: 'auto',
					output_format: 'png'
				});
				const response = Buffer.from(JSON.stringify({ data: [{ b64_json: outputBase64 }] }));
				return {
					body: Readable.from([response]),
					headers: {
						'content-length': String(response.byteLength),
						'content-type': 'application/json',
						'x-oneapi-request-id': request.headers['X-Image-Request-Id']!
					},
					status: 200
				};
			}
		});
		const workerClient = {
			async withTokenKey<T>(
				input: WorkerTokenKeyInput,
				consume: (key: string) => T | Promise<T>
			): Promise<T> {
				expect(input).toMatchObject({ jobId, tokenId, userId: newApiUserId });
				return consume(rawKey);
			}
		};
		const repository = new ExecutionRepository(pool);
		const storage = new FileStorage({ root: storageRoot! });
		execution = new ImageExecutionService({
			imageClient,
			logger: { warn: vi.fn() },
			repository,
			storage,
			workerClientFor: (baseUrl) => {
				expect(baseUrl).toBe('http://new-api-internal:3000');
				return workerClient;
			}
		});
		const processor = createVersionedImageProcessor(execution, { warn: vi.fn() });
		const trackedProcessor: ImageGenerationProcessor = async (...args) => {
			const running = Promise.resolve(processor(...args));
			const settled = running.then(
				() => undefined,
				() => undefined
			);
			activeProcessor = settled;
			try {
				await running;
			} finally {
				if (activeProcessor === settled) activeProcessor = undefined;
			}
		};
		worker = createImageGenerationWorker({
			concurrency: 1,
			connection: workerConnection!,
			processor: trackedProcessor
		});

		const bullJob = await enqueueImageGenerationJob(queue!, jobId);
		expect(bullJob.data).toEqual({ version: 1, jobId });
		expect(bullJob.opts.attempts).toBe(1);
		expect(JSON.stringify(bullJob.data)).not.toContain(rawKey);
		await worker.start();

		const job = await waitFor(async () => {
			const result = await pool.query<{
				attempt_count: number;
				error_code: string | null;
				last_request_id: string | null;
				reservation_bytes: string;
				status: string;
				worker_lease_id: string | null;
			}>(
				`SELECT status, attempt_count, last_request_id, reservation_bytes::text,
				        worker_lease_id, error_code
				 FROM image_jobs WHERE id = $1`,
				[jobId]
			);
			const current = result.rows[0];
			if (current && ['cancelled', 'failed', 'succeeded', 'uncertain'].includes(current.status)) {
				return current;
			}
			if ((await bullJob.getState()) === 'failed') {
				throw new Error('BullMQ marked the image Worker job as failed');
			}
			return undefined;
		});
		expect(job).toMatchObject({
			attempt_count: 1,
			error_code: null,
			reservation_bytes: '0',
			status: 'succeeded',
			worker_lease_id: null
		});
		expect(job.last_request_id).toMatch(/^img_[0-9a-f-]{36}$/);
		expect(relayCalls).toBe(1);

		const attempt = await pool.query<{
			error_code: string | null;
			http_status: number | null;
			request_dispatched_at: Date | null;
			request_id: string;
			status: string;
		}>('SELECT status, request_id, request_dispatched_at, http_status, error_code FROM job_attempts WHERE job_id = $1', [jobId]);
		expect(attempt.rows).toHaveLength(1);
		expect(attempt.rows[0]).toMatchObject({ error_code: null, http_status: 200, status: 'succeeded' });
		expect(attempt.rows[0]?.request_dispatched_at).toBeInstanceOf(Date);
		expect(attempt.rows[0]?.request_id).toBe(job.last_request_id);

		const generated = await pool.query<{
			id: string;
			mime_type: string;
			position: number;
			size_bytes: string;
			storage_key: string;
		}>('SELECT id, position, storage_key, mime_type, size_bytes::text FROM generated_images WHERE job_id = $1', [jobId]);
		expect(generated.rows).toHaveLength(1);
		expect(generated.rows[0]).toMatchObject({
			mime_type: 'image/png',
			position: 0,
			size_bytes: String(outputBytes.byteLength)
		});
		const storedChunks: Buffer[] = [];
		for await (const chunk of await storage.openRead(generated.rows[0]!.storage_key)) {
			storedChunks.push(Buffer.from(chunk));
		}
		expect(Buffer.concat(storedChunks)).toEqual(outputBytes);

		const account = await pool.query<{
			over_quota: boolean;
			reserved_bytes: string;
			result_bytes: string;
			temporary_bytes: string;
		}>(
			`SELECT result_bytes::text, temporary_bytes::text, reserved_bytes::text, over_quota
			 FROM storage_accounts WHERE user_id = $1`,
			[userId]
		);
		expect(account.rows[0]).toEqual({
			over_quota: false,
			reserved_bytes: '0',
			result_bytes: String(outputBytes.byteLength),
			temporary_bytes: '0'
		});

		const billing = await pool.query<{
			consume_quota: string | null;
			refund_quota: string | null;
			request_id: string;
			status: string;
		}>('SELECT status, request_id, consume_quota::text, refund_quota::text FROM job_billing_records WHERE job_id = $1', [jobId]);
		expect(billing.rows).toHaveLength(1);
		expect(billing.rows[0]).toEqual({
			consume_quota: null,
			refund_quota: null,
			request_id: job.last_request_id,
			status: 'pending'
		});

		const databaseSnapshot = await pool.query<{ snapshot: string }>(
			`SELECT jsonb_build_object(
			   'user', (SELECT to_jsonb(p) FROM user_profiles p WHERE p.id = $1),
			   'account', (SELECT to_jsonb(a) FROM storage_accounts a WHERE a.user_id = $1),
			   'job', (SELECT to_jsonb(j) FROM image_jobs j WHERE j.id = $2),
			   'attempts', (SELECT COALESCE(jsonb_agg(to_jsonb(t)), '[]'::jsonb) FROM job_attempts t WHERE t.job_id = $2),
			   'images', (SELECT COALESCE(jsonb_agg(to_jsonb(i)), '[]'::jsonb) FROM generated_images i WHERE i.job_id = $2),
			   'billing', (SELECT COALESCE(jsonb_agg(to_jsonb(b)), '[]'::jsonb) FROM job_billing_records b WHERE b.job_id = $2)
			 )::text AS snapshot`,
			[userId, jobId]
		);
		expect(databaseSnapshot.rows[0]?.snapshot).not.toContain(rawKey);
		const persistedBullJob = await producerConnection!.hgetall(queue!.toKey(jobId));
		expect(JSON.parse(persistedBullJob.data!)).toEqual({ version: 1, jobId });
		expect(JSON.stringify(persistedBullJob)).not.toContain(rawKey);

		await waitFor(async () => ((await bullJob.getState()) === 'completed' ? true : undefined));
	});
});
