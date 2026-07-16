import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import {
	closeImageGenerationQueue,
	createImageGenerationQueue,
	enqueueImageGenerationJob,
	getImageGenerationQueue
} from '$lib/server/queue/queue';
import {
	IMAGE_GENERATION_COMPLETED_RETENTION,
	IMAGE_GENERATION_FAILED_RETENTION,
	IMAGE_GENERATION_JOB_NAME,
	IMAGE_GENERATION_QUEUE_NAME,
	IMAGE_GENERATION_QUEUE_PREFIX
} from '$lib/server/queue/constants';
import { logger } from '$lib/server/logger';

const jobId = '22222222-2222-4222-8222-222222222222';

function redisConnection() {
	return new EventEmitter() as never;
}

describe('image generation queue', () => {
	it('uses the fixed queue name and bull prefix', async () => {
		const queue = createImageGenerationQueue(redisConnection());

		expect(queue.name).toBe(IMAGE_GENERATION_QUEUE_NAME);
		expect(queue.opts.prefix).toBe(IMAGE_GENERATION_QUEUE_PREFIX);

		await closeImageGenerationQueue(queue);
	});

	it('adds only the v1 job payload with one attempt and durable BullMQ records', async () => {
		const add = vi.fn().mockResolvedValue({ id: jobId });
		const queue = { add };

		await enqueueImageGenerationJob(queue as never, jobId);

		expect(add).toHaveBeenCalledWith(
			IMAGE_GENERATION_JOB_NAME,
			{ version: 1, jobId },
			{
				jobId,
				attempts: 1,
				removeOnComplete: IMAGE_GENERATION_COMPLETED_RETENTION,
				removeOnFail: IMAGE_GENERATION_FAILED_RETENTION
			}
		);
	});

	it('rejects a non-UUID before touching Redis', async () => {
		const add = vi.fn();
		await expect(enqueueImageGenerationJob({ add } as never, 'invalid')).rejects.toThrow();
		expect(add).not.toHaveBeenCalled();
	});

	it('does not silently reuse the singleton with another Redis connection', async () => {
		const firstConnection = redisConnection();
		const queue = getImageGenerationQueue(firstConnection);
		expect(() => getImageGenerationQueue(redisConnection())).toThrow('already bound');
		await closeImageGenerationQueue(queue);
	});

	it('registers a sanitized queue error listener', async () => {
		const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
		const connection = redisConnection();
		const queue = createImageGenerationQueue(connection);
		const error = Object.assign(new Error('AUTH failed for redis://:queue-password@redis:6379'), {
			command: { name: 'auth', args: ['queue-password'] }
		});

		queue.emit('error', error);

		const serialized = JSON.stringify(warn.mock.calls);
		expect(serialized).not.toContain('queue-password');
		expect(serialized).not.toContain('command');
		expect(serialized).toContain('[REDACTED]');
		expect((connection as EventEmitter).listenerCount('error')).toBeGreaterThan(0);
		await closeImageGenerationQueue(queue);
		vi.restoreAllMocks();
	});
});
