import type { Pool } from 'pg';
import type Redis from 'ioredis';

import { getConfig, type AppConfig } from '../config';
import { getDbPool } from '../db';
import { AppError } from '../errors';
import {
	getImageGenerationQueue,
	getRedisConnection,
	removeImageGenerationJob
} from '../queue';
import { FileStorage } from '../storage';
import { HistoryRepository } from './history-repository';
import { ImageHistoryService } from './history-service';

export class ImageHistoryRuntimeConfigurationError extends AppError {
	constructor() {
		super('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
		this.name = 'ImageHistoryRuntimeConfigurationError';
	}
}

export interface ImageHistoryRuntimeDependencies {
	redis: Redis;
	removeQueued?: (jobId: string) => Promise<unknown>;
	storage: FileStorage;
}

export interface ImageHistoryRuntime {
	repository: HistoryRepository;
	service: ImageHistoryService;
	storage: FileStorage;
}

let cachedRuntime: ImageHistoryRuntime | undefined;

function requireConfiguration(config: AppConfig): void {
	if (
		!config.databaseUrl ||
		!config.redisUrl ||
		(config.nodeEnv === 'production' && !config.imageStorageRootConfigured)
	) {
		throw new ImageHistoryRuntimeConfigurationError();
	}
}

export function createImageHistoryRuntime(
	config: AppConfig,
	pool: Pool,
	dependencies: ImageHistoryRuntimeDependencies
): ImageHistoryRuntime {
	requireConfiguration(config);
	const repository = new HistoryRepository(pool);
	return {
		repository,
		service: new ImageHistoryService({
			redis: dependencies.redis,
			removeQueued: dependencies.removeQueued,
			repository,
			storage: dependencies.storage
		}),
		storage: dependencies.storage
	};
}

export function getImageHistoryRuntime(): ImageHistoryRuntime {
	if (!cachedRuntime) {
		const config = getConfig();
		requireConfiguration(config);
		const redis = getRedisConnection(config);
		const queue = getImageGenerationQueue(redis);
		cachedRuntime = createImageHistoryRuntime(config, getDbPool(config), {
			redis,
			removeQueued: (jobId) => removeImageGenerationJob(queue, jobId),
			storage: new FileStorage({ root: config.imageStorageRoot })
		});
	}
	return cachedRuntime;
}

export function resetImageHistoryRuntimeForTests(): void {
	cachedRuntime = undefined;
}
