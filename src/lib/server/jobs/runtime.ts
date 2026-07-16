import type { Pool } from 'pg';

import { getConfig, type AppConfig } from '../config';
import { getDbPool } from '../db';
import { AppError } from '../errors';
import { logger } from '../logger';
import {
	enqueueImageGenerationJob,
	getImageGenerationQueue,
	getRedisConnection
} from '../queue';
import { FileStorage } from '../storage';
import { getTokenRuntime } from '../token/runtime';
import type { TokenService } from '../token/service';
import { SubmissionRepository } from './submission-repository';
import {
	JobSubmissionService,
	type JobSubmissionServiceDependencies
} from './submission-service';

export class JobSubmissionRuntimeConfigurationError extends AppError {
	constructor() {
		super('SUBMISSION_UNAVAILABLE', '任务提交服务暂时不可用。', 503);
		this.name = 'JobSubmissionRuntimeConfigurationError';
	}
}

export interface JobSubmissionRuntimeDependencies {
	enqueue: JobSubmissionServiceDependencies['enqueue'];
	logger: JobSubmissionServiceDependencies['logger'];
	storage: FileStorage;
	tokens: TokenService;
}

export interface JobSubmissionRuntime {
	repository: SubmissionRepository;
	service: JobSubmissionService;
	storage: FileStorage;
}

let cachedRuntime: JobSubmissionRuntime | undefined;

function requireSubmissionConfiguration(config: AppConfig): void {
	if (
		!config.databaseUrl ||
		!config.redisUrl ||
		(config.nodeEnv === 'production' && !config.imageStorageRootConfigured)
	) {
		throw new JobSubmissionRuntimeConfigurationError();
	}
}

export function createJobSubmissionRuntime(
	config: AppConfig,
	pool: Pool,
	dependencies: JobSubmissionRuntimeDependencies
): JobSubmissionRuntime {
	requireSubmissionConfiguration(config);
	const repository = new SubmissionRepository(pool);
	return {
		repository,
		service: new JobSubmissionService({
			enqueue: dependencies.enqueue,
			logger: dependencies.logger,
			repository,
			storage: dependencies.storage,
			tokens: dependencies.tokens
		}),
		storage: dependencies.storage
	};
}

export function getJobSubmissionRuntime(): JobSubmissionRuntime {
	if (!cachedRuntime) {
		const config = getConfig();
		requireSubmissionConfiguration(config);
		const connection = getRedisConnection(config);
		const queue = getImageGenerationQueue(connection);
		cachedRuntime = createJobSubmissionRuntime(config, getDbPool(config), {
			enqueue: (jobId) => enqueueImageGenerationJob(queue, jobId),
			logger,
			storage: new FileStorage({ root: config.imageStorageRoot }),
			tokens: getTokenRuntime().service
		});
	}
	return cachedRuntime;
}

export function resetJobSubmissionRuntimeForTests(): void {
	cachedRuntime = undefined;
}
