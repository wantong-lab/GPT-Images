import Redis, { type RedisOptions } from 'ioredis';

import { attachSafeRedisErrorHandler } from './connection';

export type WorkerRedisConnectionOptions = Omit<
	RedisOptions,
	'lazyConnect' | 'maxRetriesPerRequest' | 'enableOfflineQueue'
>;

const WORKER_REDIS_OPTIONS: Pick<
	RedisOptions,
	'lazyConnect' | 'maxRetriesPerRequest' | 'enableOfflineQueue' | 'connectTimeout'
> = {
	connectTimeout: 5_000,
	enableOfflineQueue: true,
	lazyConnect: true,
	maxRetriesPerRequest: null
};

/** Create the persistent Redis connection used only by BullMQ consumers. */
export function createWorkerRedisConnection(
	redisUrl: string,
	options: WorkerRedisConnectionOptions = {}
): Redis {
	if (typeof redisUrl !== 'string' || redisUrl.trim().length === 0) {
		throw new Error('REDIS_URL is required to create the Worker Redis connection');
	}
	if (options.keyPrefix !== undefined) throw new Error('Redis keyPrefix is not supported');

	return attachSafeRedisErrorHandler(
		new Redis(redisUrl, {
			...options,
			...WORKER_REDIS_OPTIONS,
			keyPrefix: undefined
		})
	);
}

export async function closeWorkerRedisConnection(connection: Redis): Promise<void> {
	if (connection.status === 'end') return;
	await new Promise<void>((resolve) => {
		connection.once('end', resolve);
		connection.disconnect();
	});
}
