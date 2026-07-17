import {
	Worker,
	type Processor,
	type WorkerOptions
} from 'bullmq';
import type Redis from 'ioredis';

import { logger, serializeError } from '../logger';
import { attachSafeRedisErrorHandler } from './connection';
import {
	IMAGE_GENERATION_JOB_NAME,
	IMAGE_GENERATION_QUEUE_NAME,
	IMAGE_GENERATION_QUEUE_PREFIX
} from './constants';
import type { ImageGenerationJobPayload } from './types';

export type ImageGenerationProcessor = Processor<
	ImageGenerationJobPayload,
	void,
	typeof IMAGE_GENERATION_JOB_NAME
>;
export type ImageGenerationWorker = Worker<
	ImageGenerationJobPayload,
	void,
	typeof IMAGE_GENERATION_JOB_NAME
>;
export type ImageGenerationWorkerFactory = (
	name: string,
	processor: ImageGenerationProcessor,
	options: WorkerOptions
) => ImageGenerationWorker;

export interface CreateImageGenerationWorkerOptions {
	concurrency: number;
	connection: Redis;
	factory?: ImageGenerationWorkerFactory;
	processor: ImageGenerationProcessor;
}

export interface ManagedImageGenerationWorker {
	readonly done: Promise<void>;
	readonly worker: ImageGenerationWorker;
	start(): Promise<void>;
	stop(force?: boolean): Promise<void>;
}

const defaultFactory: ImageGenerationWorkerFactory = (name, processor, options) =>
	new Worker<ImageGenerationJobPayload, void, typeof IMAGE_GENERATION_JOB_NAME>(
		name,
		processor,
		options
	);

function validateConcurrency(value: number): number {
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new RangeError('Worker concurrency must be a positive safe integer');
	}
	return value;
}

class ManagedWorker implements ManagedImageGenerationWorker {
	#runPromise: Promise<void> | undefined;
	#startPromise: Promise<void> | undefined;
	#stopPromise: Promise<void> | undefined;
	#stopped = false;

	constructor(readonly worker: ImageGenerationWorker) {}

	get done(): Promise<void> {
		return this.#runPromise ?? Promise.resolve();
	}

	start(): Promise<void> {
		if (this.#stopped) return Promise.reject(new Error('Image generation Worker is stopped'));
		if (this.#startPromise) return this.#startPromise;

		this.#runPromise = this.worker.run();
		this.#runPromise.catch((error: unknown) => {
			logger.error(
				{
					component: 'image-generation-worker',
					error: serializeError(error),
					event: 'worker.run_failed'
				},
				'Image generation Worker stopped unexpectedly'
			);
		});
		this.#startPromise = this.worker.waitUntilReady().then(
			() => undefined,
			async (error: unknown) => {
				try {
					await this.stop(true);
				} catch (closeError) {
					logger.warn(
						{
							component: 'image-generation-worker',
							error: serializeError(closeError),
							event: 'worker.start_cleanup_failed'
						},
						'Image generation Worker startup cleanup failed'
					);
				}
				throw error;
			}
		);
		return this.#startPromise;
	}

	stop(force = false): Promise<void> {
		if (this.#stopPromise) return this.#stopPromise;
		this.#stopped = true;
		this.#stopPromise = (async () => {
			await this.worker.close(force);
			if (this.#runPromise) await this.#runPromise;
		})();
		return this.#stopPromise;
	}
}

/** Construct a non-running Worker so startup recovery can finish before consumption begins. */
export function createImageGenerationWorker(
	options: CreateImageGenerationWorkerOptions
): ManagedImageGenerationWorker {
	const concurrency = validateConcurrency(options.concurrency);
	attachSafeRedisErrorHandler(options.connection);
	const factory = options.factory ?? defaultFactory;
	const worker = factory(IMAGE_GENERATION_QUEUE_NAME, options.processor, {
		autorun: false,
		concurrency,
		connection: options.connection,
		prefix: IMAGE_GENERATION_QUEUE_PREFIX
	});
	worker.on('error', (error: Error) => {
		logger.warn(
			{
				component: 'image-generation-worker',
				error: serializeError(error),
				event: 'worker.error'
			},
			'Image generation Worker error'
		);
	});
	return new ManagedWorker(worker);
}
