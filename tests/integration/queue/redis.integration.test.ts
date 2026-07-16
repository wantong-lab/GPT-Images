import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type Redis from 'ioredis';

import {
	closeRedisConnection,
	createRedisConnection
} from '../../../src/lib/server/queue/connection';
import {
	IMAGE_GENERATION_COMPLETED_RETENTION,
	IMAGE_GENERATION_FAILED_RETENTION,
	closeImageGenerationQueue,
	createImageGenerationQueue,
	enqueueImageGenerationJob,
	pingRedis,
	type ImageGenerationQueue
} from '../../../src/lib/server/queue';

const testRedisUrl = process.env.TEST_REDIS_URL;

describe('Redis/BullMQ integration', () => {
	it('requires TEST_REDIS_URL; integration tests never silently skip', () => {
		if (!testRedisUrl) {
			throw new Error(
				'TEST_REDIS_URL is required for Redis integration tests (start the independent image Redis service first)'
			);
		}
	});

	if (!testRedisUrl) return;

	let connection: Redis;
	let queue: ImageGenerationQueue;

	beforeAll(async () => {
		connection = createRedisConnection(testRedisUrl);
		await pingRedis(connection);
		queue = createImageGenerationQueue(connection);
	});

	afterAll(async () => {
		if (queue) await closeImageGenerationQueue(queue);
		if (connection) await closeRedisConnection(connection);
	});

	it('enqueues a UUID job with the versioned minimal payload and durable options', async () => {
		const jobId = randomUUID();
		try {
			const created = await enqueueImageGenerationJob(queue, jobId);
			const duplicate = await enqueueImageGenerationJob(queue, jobId);
			expect(created.id).toBe(jobId);
			expect(duplicate.id).toBe(jobId);
			expect(created.name).toBe('generate-image');
			expect(created.data).toEqual({ version: 1, jobId });
			expect(created.opts.attempts).toBe(1);
			expect(created.opts.removeOnComplete).toEqual(IMAGE_GENERATION_COMPLETED_RETENTION);
			expect(created.opts.removeOnFail).toEqual(IMAGE_GENERATION_FAILED_RETENTION);
			expect(queue.toKey(jobId)).toBe(`bull:image-generation:${jobId}`);
			const keys = await connection.keys('*');
			expect(keys.length).toBeGreaterThan(0);
			expect(keys.every((key) => key.startsWith('bull:image-generation:'))).toBe(true);
			expect(JSON.stringify(created.data)).not.toMatch(/api.?key|authorization|prompt|secret|token/i);
			expect((await queue.getJobCounts('waiting')).waiting).toBe(1);
		} finally {
			await queue.remove(jobId);
		}
	});

	it('closes BullMQ and Redis connections explicitly', async () => {
		await closeImageGenerationQueue(queue);
		await closeRedisConnection(connection);
		expect(connection.status).toBe('end');
	});
});
