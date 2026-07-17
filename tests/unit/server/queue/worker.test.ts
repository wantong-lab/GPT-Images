import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import {
	createImageGenerationWorker,
	type ImageGenerationWorkerFactory
} from '$lib/server/queue/worker';
import {
	IMAGE_GENERATION_QUEUE_NAME,
	IMAGE_GENERATION_QUEUE_PREFIX
} from '$lib/server/queue/constants';

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

describe('managed image generation Worker', () => {
	it('constructs BullMQ with autorun disabled and an injected processor', async () => {
		const stopped = deferred();
		const rawWorker = Object.assign(new EventEmitter(), {
			close: vi.fn(async () => stopped.resolve()),
			run: vi.fn(() => stopped.promise),
			waitUntilReady: vi.fn().mockResolvedValue(undefined)
		});
		const factory = vi.fn(() => rawWorker) as unknown as ImageGenerationWorkerFactory;
		const connection = new EventEmitter() as never;
		const processor = vi.fn().mockResolvedValue(undefined);

		const managed = createImageGenerationWorker({
			concurrency: 4,
			connection,
			factory,
			processor
		});

		expect(factory).toHaveBeenCalledWith(
			IMAGE_GENERATION_QUEUE_NAME,
			processor,
			expect.objectContaining({
				autorun: false,
				concurrency: 4,
				connection,
				prefix: IMAGE_GENERATION_QUEUE_PREFIX
			})
		);
		expect(rawWorker.run).not.toHaveBeenCalled();

		await managed.start();
		expect(rawWorker.run).toHaveBeenCalledOnce();
		expect(rawWorker.waitUntilReady).toHaveBeenCalledOnce();

		await managed.stop();
		expect(rawWorker.close).toHaveBeenCalledWith(false);
		await expect(managed.done).resolves.toBeUndefined();
	});

	it('rejects unsafe concurrency before constructing BullMQ', () => {
		const factory = vi.fn() as unknown as ImageGenerationWorkerFactory;

		for (const concurrency of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
			expect(() =>
				createImageGenerationWorker({
					concurrency,
					connection: new EventEmitter() as never,
					factory,
					processor: vi.fn()
				})
			).toThrow();
		}
		expect(factory).not.toHaveBeenCalled();
	});

	it('makes start and graceful stop idempotent', async () => {
		const stopped = deferred();
		const rawWorker = Object.assign(new EventEmitter(), {
			close: vi.fn(async () => stopped.resolve()),
			run: vi.fn(() => stopped.promise),
			waitUntilReady: vi.fn().mockResolvedValue(undefined)
		});
		const managed = createImageGenerationWorker({
			concurrency: 1,
			connection: new EventEmitter() as never,
			factory: vi.fn(() => rawWorker) as unknown as ImageGenerationWorkerFactory,
			processor: vi.fn()
		});

		await Promise.all([managed.start(), managed.start()]);
		await Promise.all([managed.stop(), managed.stop()]);

		expect(rawWorker.run).toHaveBeenCalledOnce();
		expect(rawWorker.close).toHaveBeenCalledOnce();
	});

	it('force-closes the Worker when its startup readiness handshake fails', async () => {
		const stopped = deferred();
		const rawWorker = Object.assign(new EventEmitter(), {
			close: vi.fn(async () => stopped.resolve()),
			run: vi.fn(() => stopped.promise),
			waitUntilReady: vi.fn().mockRejectedValue(new Error('Redis unavailable'))
		});
		const managed = createImageGenerationWorker({
			concurrency: 1,
			connection: new EventEmitter() as never,
			factory: vi.fn(() => rawWorker) as unknown as ImageGenerationWorkerFactory,
			processor: vi.fn()
		});

		await expect(managed.start()).rejects.toThrow('Redis unavailable');
		expect(rawWorker.close).toHaveBeenCalledWith(true);
		await expect(managed.done).resolves.toBeUndefined();
	});
});
