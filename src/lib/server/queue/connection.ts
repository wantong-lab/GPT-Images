import Redis, { type RedisOptions } from 'ioredis';

import { getConfig, type AppConfig } from '../config';
import { logger, serializeError } from '../logger';

export type RedisConnectionOptions = Omit<RedisOptions, 'lazyConnect' | 'maxRetriesPerRequest' | 'enableOfflineQueue'>;

const DEFAULT_REDIS_OPTIONS: Pick<
	RedisOptions,
	'lazyConnect' | 'maxRetriesPerRequest' | 'enableOfflineQueue' | 'connectTimeout' | 'commandTimeout'
> = {
	commandTimeout: 5_000,
	connectTimeout: 5_000,
	lazyConnect: true,
	maxRetriesPerRequest: 1,
	enableOfflineQueue: false
};

let defaultConnection: Redis | undefined;
let defaultRedisUrl: string | undefined;
const protectedConnections = new WeakSet<Redis>();

/** Ensure even caller-supplied ioredis instances cannot fall back to raw stderr errors. */
export function attachSafeRedisErrorHandler(connection: Redis): Redis {
	if (protectedConnections.has(connection)) return connection;
	connection.on('error', (error) => {
		logger.warn(
			{ component: 'image-redis', error: serializeError(error), event: 'redis.connection_error' },
			'Redis connection error'
		);
	});
	protectedConnections.add(connection);
	return connection;
}

function configuredRedisUrl(source: string | AppConfig): string | undefined {
	return typeof source === 'string' ? source : source.redisUrl;
}

/** Create a producer connection with fail-fast queue semantics and no client-side key prefix. */
export function createRedisConnection(
	source: string | AppConfig = getConfig(),
	options: RedisConnectionOptions = {}
): Redis {
	const redisUrl = configuredRedisUrl(source);
	if (!redisUrl) throw new Error('REDIS_URL is required to create the Redis connection');
	if (options.keyPrefix !== undefined) throw new Error('Redis keyPrefix is not supported');

	const connection = new Redis(redisUrl, {
		...options,
		...DEFAULT_REDIS_OPTIONS,
		keyPrefix: undefined
	});
	return attachSafeRedisErrorHandler(connection);
}

export function getRedisConnection(source: string | AppConfig = getConfig()): Redis {
	const redisUrl = configuredRedisUrl(source);
	if (!redisUrl) throw new Error('REDIS_URL is required to create the Redis connection');
	if (defaultConnection && redisUrl !== defaultRedisUrl) {
		throw new Error('The default Redis connection is already bound to another URL');
	}
	if (!defaultConnection) {
		defaultConnection = createRedisConnection(redisUrl);
		defaultRedisUrl = redisUrl;
	}
	return defaultConnection;
}

export async function closeRedisConnection(connection?: Redis): Promise<void> {
	const target = connection ?? defaultConnection;
	if (!target) return;

	// disconnect() is deterministic for a lazy producer and does not enqueue a QUIT
	// command after the stream has already started closing. Wait for its end event so
	// callers can safely tear down the process immediately afterwards.
	if (target.status !== 'end') {
		await new Promise<void>((resolve) => {
			target.once('end', resolve);
			target.disconnect();
		});
	}
	if (target === defaultConnection) {
		defaultConnection = undefined;
		defaultRedisUrl = undefined;
	}
}
