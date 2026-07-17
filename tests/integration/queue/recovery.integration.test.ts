import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type Redis from 'ioredis';
import type { Pool } from 'pg';

import { closeDbPool, createDbPool, runMigrations } from '../../../src/lib/server/db';
import {
	closeImageGenerationQueue,
	closeRedisConnection,
	createImageGenerationQueue,
	createRedisConnection,
	reconcileQueuedImageJobs,
	type ImageGenerationQueue
} from '../../../src/lib/server/queue';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const testRedisUrl = process.env.TEST_REDIS_URL;

describe('PostgreSQL to BullMQ recovery integration', () => {
	it('requires both independent integration services; the recovery test never silently skips', () => {
		if (!testDatabaseUrl || !testRedisUrl) {
			throw new Error('TEST_DATABASE_URL and TEST_REDIS_URL are required for queue recovery integration tests');
		}
	});

	if (!testDatabaseUrl || !testRedisUrl) return;

	let pool: Pool;
	let connection: Redis;
	let queue: ImageGenerationQueue;
	const userId = randomUUID();
	const firstJobId = randomUUID();
	const secondJobId = randomUUID();
	const fixtureJobIds = new Set<string>([firstJobId, secondJobId]);

	async function insertQueuedJobs(jobIds: readonly string[], createdAtCursor: string): Promise<void> {
		const idempotencyKeys = jobIds.map(() => randomUUID());
		await pool.query(
			`INSERT INTO image_jobs
			 (id, user_id, token_id, mode, status, model, requested_outputs,
			  idempotency_key, request_fingerprint, created_at, updated_at)
			 SELECT fixture.id, $2::uuid, 1, 'generation', 'queued', 'test-model', 1,
			        fixture.idempotency_key, $3::bytea, $4::timestamptz, $4::timestamptz
			 FROM unnest($1::uuid[], $5::uuid[]) AS fixture(id, idempotency_key)`,
			[jobIds, userId, Buffer.alloc(32), createdAtCursor, idempotencyKeys]
		);
		for (const jobId of jobIds) fixtureJobIds.add(jobId);
	}

	async function removeQueuedJobFixtures(jobIds: readonly string[]): Promise<void> {
		for (const jobId of jobIds) {
			try {
				await queue.remove(jobId);
			} catch {
				// The regression may fail before its Redis record is created.
			}
		}
		await pool.query('DELETE FROM image_jobs WHERE id = ANY($1::uuid[])', [jobIds]);
		for (const jobId of jobIds) fixtureJobIds.delete(jobId);
	}

	beforeAll(async () => {
		pool = createDbPool(testDatabaseUrl, { max: 2 });
		await runMigrations(pool, { migrationsDir: 'migrations' });
		connection = createRedisConnection(testRedisUrl);
		await connection.connect();
		queue = createImageGenerationQueue(connection);
		await pool.query(
			`INSERT INTO user_profiles
			 (id, new_api_user_id, username, role, status, last_verified_at)
			 VALUES ($1, $2, $3, 1, 1, now())`,
			[userId, Date.now() * 1_000 + Math.floor(Math.random() * 1_000), `recovery-${userId}`]
		);
		await pool.query(
			`INSERT INTO image_jobs
			 (id, user_id, token_id, mode, status, model, requested_outputs,
			  idempotency_key, request_fingerprint, created_at, updated_at)
			 VALUES
			 ($1, $3, 1, 'generation', 'queued', 'test-model', 1, $4, $6, $8, $8),
			 ($2, $3, 1, 'generation', 'queued', 'test-model', 1, $5, $7, $9, $9)`,
			[
				firstJobId,
				secondJobId,
				userId,
				randomUUID(),
				randomUUID(),
				Buffer.alloc(32),
				Buffer.alloc(32),
				new Date('2026-01-01T00:00:00Z'),
				new Date('2026-01-01T00:00:01Z')
			]
		);
	});

	afterAll(async () => {
		if (queue) {
			for (const jobId of fixtureJobIds) {
				try {
					await queue.remove(jobId);
				} catch {
					// The isolated Redis may already have been cleared by a failed test.
				}
			}
			await closeImageGenerationQueue(queue);
		}
		if (connection) await closeRedisConnection(connection);
		if (pool) {
			await pool.query('DELETE FROM image_jobs WHERE user_id = $1', [userId]);
			await pool.query('DELETE FROM user_profiles WHERE id = $1', [userId]);
			await closeDbPool(pool);
		}
	});

	it('recreates a queued BullMQ job after Redis is completely cleared', async () => {
		await connection.flushdb();
		expect(await queue.getJob(firstJobId)).toBeUndefined();
		expect(await queue.getJob(secondJobId)).toBeUndefined();

		const result = await reconcileQueuedImageJobs(pool, queue, 1);

		expect(result.reenqueued).toBeGreaterThanOrEqual(2);
		for (const jobId of [firstJobId, secondJobId]) {
			const recovered = await queue.getJob(jobId);
			expect(recovered?.data).toEqual({ version: 1, jobId });
			expect(await recovered?.getState()).toBe('waiting');
		}
	});

	it('paginates past an existing first job to recover a missing later job', async () => {
		await queue.remove(secondJobId);
		expect(await queue.getJob(firstJobId)).toBeDefined();
		expect(await queue.getJob(secondJobId)).toBeUndefined();

		const result = await reconcileQueuedImageJobs(pool, queue, 1);

		expect(result.existing).toBeGreaterThanOrEqual(1);
		expect(result.reenqueued).toBeGreaterThanOrEqual(1);
		expect(await queue.getJob(secondJobId)).toBeDefined();
	});

	it('preserves PostgreSQL microseconds when a one-row page shares one timestamp', async () => {
		const jobIds = [randomUUID(), randomUUID()];
		await insertQueuedJobs(jobIds, '2025-01-01T00:00:00.000001Z');
		try {
			await connection.flushdb();

			const result = await reconcileQueuedImageJobs(pool, queue, 1);

			expect(result.reenqueued).toBeGreaterThanOrEqual(jobIds.length);
			for (const jobId of jobIds) {
				const recovered = await queue.getJob(jobId);
				expect(recovered?.data).toEqual({ version: 1, jobId });
				expect(await recovered?.getState()).toBe('waiting');
			}
		} finally {
			await removeQueuedJobFixtures(jobIds);
		}
	});

	it('recovers 101 same-microsecond rows across the default page boundary', async () => {
		const jobIds = Array.from({ length: 101 }, () => randomUUID());
		await insertQueuedJobs(jobIds, '2024-01-01T00:00:00.000001Z');
		try {
			await connection.flushdb();

			const result = await reconcileQueuedImageJobs(pool, queue);

			expect(result.reenqueued).toBeGreaterThanOrEqual(jobIds.length);
			for (const jobId of jobIds) {
				const recovered = await queue.getJob(jobId);
				expect(recovered?.data).toEqual({ version: 1, jobId });
				expect(await recovered?.getState()).toBe('waiting');
			}
		} finally {
			await removeQueuedJobFixtures(jobIds);
		}
	});
});
