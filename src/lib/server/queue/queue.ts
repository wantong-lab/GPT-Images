import { Queue, type Job, type QueueOptions } from 'bullmq';
import type Redis from 'ioredis';

import { logger, serializeError } from '../logger';
import { attachSafeRedisErrorHandler } from './connection';
import {
	IMAGE_GENERATION_COMPLETED_RETENTION,
	IMAGE_GENERATION_FAILED_RETENTION,
	IMAGE_GENERATION_JOB_NAME,
	IMAGE_GENERATION_QUEUE_NAME,
	IMAGE_GENERATION_QUEUE_PREFIX
} from './constants';
import { createImageGenerationJobPayload, type ImageGenerationJobPayload } from './types';

export type ImageGenerationQueue = Queue<ImageGenerationJobPayload>;

let defaultQueue: ImageGenerationQueue | undefined;
let defaultQueueConnection: Redis | undefined;

/** Construct the one queue used by the image producer and worker. */
export function createImageGenerationQueue(connection: Redis): ImageGenerationQueue {
	attachSafeRedisErrorHandler(connection);
	const options: QueueOptions = {
		connection,
		prefix: IMAGE_GENERATION_QUEUE_PREFIX
	};
	const queue = new Queue<ImageGenerationJobPayload>(IMAGE_GENERATION_QUEUE_NAME, options);
	queue.on('error', (error) => {
		logger.warn(
			{ component: 'image-generation-queue', error: serializeError(error), event: 'queue.error' },
			'Image generation queue error'
		);
	});
	return queue;
}

export function getImageGenerationQueue(connection: Redis): ImageGenerationQueue {
	if (defaultQueue && connection !== defaultQueueConnection) {
		throw new Error('The default image queue is already bound to another Redis connection');
	}
	if (!defaultQueue) {
		defaultQueue = createImageGenerationQueue(connection);
		defaultQueueConnection = connection;
	}
	return defaultQueue;
}

export async function enqueueImageGenerationJob(
	queue: ImageGenerationQueue,
	jobId: string
): Promise<Job<ImageGenerationJobPayload, void, string>> {
	const payload = createImageGenerationJobPayload(jobId);
	return queue.add(IMAGE_GENERATION_JOB_NAME, payload, {
		jobId,
		attempts: 1,
		removeOnComplete: IMAGE_GENERATION_COMPLETED_RETENTION,
		removeOnFail: IMAGE_GENERATION_FAILED_RETENTION
	});
}

/** Best-effort queue cleanup after PostgreSQL has authoritatively cancelled a queued job. */
export async function removeImageGenerationJob(
	queue: ImageGenerationQueue,
	jobId: string
): Promise<boolean> {
	const job = await queue.getJob(jobId);
	if (!job) return false;
	await job.remove();
	return true;
}

export async function closeImageGenerationQueue(queue?: ImageGenerationQueue): Promise<void> {
	const target = queue ?? defaultQueue;
	if (!target) return;

	await target.close();
	if (target === defaultQueue) {
		defaultQueue = undefined;
		defaultQueueConnection = undefined;
	}
}
