import type { PoolClient } from 'pg';
import type Redis from 'ioredis';

import { BillingSyncService } from '../jobs/billing-service';
import { CleanupRepository } from '../jobs/cleanup-repository';
import { ImageCleanupCoordinator } from '../jobs/cleanup-service';
import { ExecutionRepository } from '../jobs/execution-repository';
import { ImageExecutionService } from '../jobs/execution-service';
import { createLogger, logger as defaultLogger, serializeError } from '../logger';
import { NewApiHmacClient } from '../new-api/hmac-client';
import { NewApiImageClient } from '../new-api/image-client';
import { NewApiWorkerClient } from '../new-api/worker-client';
import {
	IMAGE_GENERATION_JOB_NAME,
	parseImageGenerationJobPayload
} from '../queue';
import { ImageQueueCoordinator } from '../queue/coordinator';
import { closeRedisConnection, createRedisConnection } from '../queue/connection';
import { pingRedis } from '../queue/health';
import {
	closeImageGenerationQueue,
	createImageGenerationQueue
} from '../queue/queue';
import { reconcileQueuedImageJobs } from '../queue/reconcile';
import {
	closeWorkerRedisConnection,
	createWorkerRedisConnection
} from '../queue/worker-connection';
import {
	createImageGenerationWorker,
	type ImageGenerationProcessor,
	type ManagedImageGenerationWorker
} from '../queue/worker';
import { checkStorage, FileStorage } from '../storage';
import { closeDbPool, createDbPool } from '../db';
import { readSecretFile } from '../security/secret-file';
import { getWorkerConfig, type WorkerConfig } from './config';

const STARTUP_COORDINATOR_RETRY_MS = 250;
const RECOVERY_SCAN_LIMIT = 1_000;
const REDIS_PREFLIGHT_TIMEOUT_MS = 5_000;

export interface ImageWorkerRuntimeLogger {
	info(fields: object, message: string): void;
	warn(fields: object, message: string): void;
}

type RuntimeCoordinator = Pick<ImageQueueCoordinator, 'runOnce' | 'start' | 'stop'>;
type RuntimeBilling = Pick<BillingSyncService, 'start' | 'stop'>;
type RuntimeCleanup = Pick<ImageCleanupCoordinator, 'runOnce' | 'start' | 'stop'>;
type RuntimeExecution = Pick<ImageExecutionService, 'abortAll'>;
type ProcessorExecution = Pick<ImageExecutionService, 'execute'>;

export interface ImageWorkerRuntimeComponents {
	billing: RuntimeBilling;
	cleanup: RuntimeCleanup;
	closeDatabase(): Promise<void>;
	closeQueue(): Promise<void>;
	closeQueueConnection(): Promise<void>;
	closeWorkerConnection(): Promise<void>;
	coordinator: RuntimeCoordinator;
	execution: RuntimeExecution;
	logger: ImageWorkerRuntimeLogger;
	preflight(): Promise<void>;
	sleep?: (milliseconds: number) => Promise<void>;
	worker: Pick<ManagedImageGenerationWorker, 'done' | 'start' | 'stop'>;
}

export class ImageWorkerRuntimeStartError extends Error {
	constructor() {
		super('Image Worker failed to start');
		this.name = 'ImageWorkerRuntimeStartError';
	}
}

export class ImageWorkerRuntimeShutdownError extends Error {
	constructor() {
		super('Image Worker did not close every resource cleanly');
		this.name = 'ImageWorkerRuntimeShutdownError';
	}
}

export class ImageWorkerPayloadError extends Error {
	constructor() {
		super('Image Worker payload is invalid');
		this.name = 'ImageWorkerPayloadError';
	}
}

export class ImageWorkerExecutionError extends Error {
	constructor() {
		super('Image Worker job execution failed');
		this.name = 'ImageWorkerExecutionError';
	}
}

function sleep(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function createVersionedImageProcessor(
	execution: ProcessorExecution,
	logger: Pick<ImageWorkerRuntimeLogger, 'warn'> = defaultLogger
): ImageGenerationProcessor {
	return async (job) => {
		let payload;
		try {
			if (job.name !== IMAGE_GENERATION_JOB_NAME) throw new ImageWorkerPayloadError();
			payload = parseImageGenerationJobPayload(job.data);
		} catch {
			logger.warn(
				{ component: 'image-worker', event: 'worker.payload_rejected' },
				'Image Worker rejected an invalid queue payload'
			);
			throw new ImageWorkerPayloadError();
		}

		try {
			await execution.execute(payload.jobId);
		} catch {
			logger.warn(
				{ component: 'image-worker', event: 'worker.job_failed', job_id: payload.jobId },
				'Image Worker job execution failed'
			);
			throw new ImageWorkerExecutionError();
		}
	};
}

export async function recoverExpiredExecutionJobs(
	repository: Pick<ExecutionRepository, 'recoverExpired'>,
	logger: Pick<ImageWorkerRuntimeLogger, 'warn'> = defaultLogger
): Promise<void> {
	let examined = 0;
	let failedObservations = 0;
	let recovered = 0;
	let skipped = 0;
	let after;
	for (;;) {
		const result = await repository.recoverExpired({ after, limit: RECOVERY_SCAN_LIMIT });
		examined += result.examined;
		failedObservations += result.failed;
		recovered += result.recovered;
		skipped += result.skipped;
		if (result.examined < RECOVERY_SCAN_LIMIT) break;
		if (!result.nextCursor) throw new ImageWorkerRuntimeStartError();
		if (
			after?.id === result.nextCursor.id &&
			after.leaseExpiresAt === result.nextCursor.leaseExpiresAt
		) {
			throw new ImageWorkerRuntimeStartError();
		}
		after = result.nextCursor;
	}
	if (failedObservations > 0) {
		logger.warn(
			{
				component: 'image-worker',
				event: 'worker.expired_recovery_incomplete',
				examined,
				failed_observations: failedObservations,
				recovered,
				skipped
			},
			'Image Worker lease recovery left rows for a later cycle'
		);
	}
}

export async function preflightWorkerResources(
	config: Pick<WorkerConfig, 'imageStorageRoot' | 'imageWorkerHmacFile'>,
	redisConnection: Redis,
	redisTimeoutMs = REDIS_PREFLIGHT_TIMEOUT_MS
): Promise<void> {
	let secret: Buffer | undefined;
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		const storage = await checkStorage(config.imageStorageRoot);
		if (!storage.ok) throw new ImageWorkerRuntimeStartError();
		secret = await readSecretFile(config.imageWorkerHmacFile);
		await Promise.race([
			pingRedis(redisConnection),
			new Promise<never>((_, reject) => {
				timeout = setTimeout(
					() => reject(new Error('Worker Redis preflight timed out')),
					redisTimeoutMs
				);
			})
		]);
	} catch {
		throw new ImageWorkerRuntimeStartError();
	} finally {
		if (timeout) clearTimeout(timeout);
		secret?.fill(0);
	}
}

export class ImageWorkerRuntime {
	readonly #components: ImageWorkerRuntimeComponents;
	readonly #sleep: (milliseconds: number) => Promise<void>;
	#startPromise: Promise<void> | undefined;
	#stopPromise: Promise<void> | undefined;
	#stopRequested = false;

	constructor(components: ImageWorkerRuntimeComponents) {
		this.#components = components;
		this.#sleep = components.sleep ?? sleep;
	}

	get done(): Promise<void> {
		return this.#components.worker.done;
	}

	start(): Promise<void> {
		if (this.#stopRequested) return Promise.reject(new ImageWorkerRuntimeStartError());
		if (this.#startPromise) return this.#startPromise;
		this.#startPromise = this.#start();
		return this.#startPromise;
	}

	stop(force = false): Promise<void> {
		if (this.#stopPromise) return this.#stopPromise;
		this.#stopRequested = true;
		this.#stopPromise = this.#stop(force);
		return this.#stopPromise;
	}

	async #start(): Promise<void> {
		try {
			await this.#components.preflight();
			for (;;) {
				if (this.#stopRequested) throw new ImageWorkerRuntimeStartError();
				const recovery = await this.#components.coordinator.runOnce();
				if (recovery.acquired) break;
				if (this.#stopRequested) throw new ImageWorkerRuntimeStartError();
				await this.#sleep(STARTUP_COORDINATOR_RETRY_MS);
			}
			if (this.#stopRequested) throw new ImageWorkerRuntimeStartError();
			await this.#components.worker.start();
			if (this.#stopRequested) throw new ImageWorkerRuntimeStartError();
			this.#components.coordinator.start();
			this.#components.billing.start();
			this.#components.cleanup.start();
		} catch (error) {
			this.#components.logger.warn(
				{
					component: 'image-worker',
					error: serializeError(error),
					event: 'worker.start_failed'
				},
				'Image Worker startup failed'
			);
			try {
				await this.stop(true);
			} catch {
				// Each failed close step has already emitted a static, non-sensitive event.
			}
			throw new ImageWorkerRuntimeStartError();
		}
	}

	async #stop(force: boolean): Promise<void> {
		let failed = false;
		const close = async (step: string, operation: () => void | Promise<void>): Promise<void> => {
			try {
				await operation();
			} catch {
				failed = true;
				this.#components.logger.warn(
					{ component: 'image-worker', event: 'worker.shutdown_step_failed', step },
					'Image Worker resource shutdown step failed'
				);
			}
		};

		let consumerStop: Promise<void> | undefined;
		try {
			consumerStop = this.#components.worker.stop(force);
			void consumerStop.catch(() => undefined);
		} catch {
			failed = true;
			this.#components.logger.warn(
				{ component: 'image-worker', event: 'worker.shutdown_step_failed', step: 'consumer' },
				'Image Worker resource shutdown step failed'
			);
		}
		await close('abort-execution', () => this.#components.execution.abortAll());
		await close('coordinator', () => this.#components.coordinator.stop());
		await close('billing', () => this.#components.billing.stop());
		await close('cleanup', () => this.#components.cleanup.stop());
		if (consumerStop) await close('consumer', () => consumerStop);
		await close('queue', () => this.#components.closeQueue());
		await close('worker-redis', () => this.#components.closeWorkerConnection());
		await close('queue-redis', () => this.#components.closeQueueConnection());
		await close('database', () => this.#components.closeDatabase());

		if (failed) throw new ImageWorkerRuntimeShutdownError();
	}
}

async function loadWorkerConcurrency(client: PoolClient): Promise<number> {
	const result = await client.query<{ value: unknown }>(
		"SELECT value FROM app_settings WHERE key = 'worker_concurrency'"
	);
	const value = result.rows[0]?.value;
	if (result.rows.length !== 1 || !Number.isSafeInteger(value) || (value as number) < 1) {
		throw new ImageWorkerRuntimeStartError();
	}
	return value as number;
}

export function createImageWorkerRuntime(
	config: WorkerConfig = getWorkerConfig()
): ImageWorkerRuntime {
	const workerLogger = createLogger(config.logLevel);
	const database = createDbPool(config.databaseUrl, { application_name: 'image-worker' });
	const queueConnection = createRedisConnection(config.redisUrl);
	const workerConnection = createWorkerRedisConnection(config.redisUrl);
	const queue = createImageGenerationQueue(queueConnection);
	const repository = new ExecutionRepository(database);
	const storage = new FileStorage({ root: config.imageStorageRoot });
	const cleanup = new ImageCleanupCoordinator({
		logger: workerLogger,
		repository: new CleanupRepository(database),
		storage
	});
	const imageClient = new NewApiImageClient();
	const workerClientFor = (baseUrl: string): NewApiWorkerClient =>
		new NewApiWorkerClient(
			new NewApiHmacClient({
				baseUrl,
				secretFile: config.imageWorkerHmacFile,
				service: 'worker'
			})
		);
	const execution = new ImageExecutionService({
		imageClient,
		logger: workerLogger,
		repository,
		storage,
		workerClientFor
	});
	const worker = createImageGenerationWorker({
		concurrency: 1,
		connection: workerConnection,
		processor: createVersionedImageProcessor(execution, workerLogger)
	});
	const coordinator = new ImageQueueCoordinator({
		database,
		loadGlobalConcurrency: async (client) => {
			const concurrency = await loadWorkerConcurrency(client);
			worker.worker.concurrency = concurrency;
			return concurrency;
		},
		logger: workerLogger,
		queue,
		reconcileQueued: async () => reconcileQueuedImageJobs(database, queue),
		recoverExpired: async () => recoverExpiredExecutionJobs(repository, workerLogger)
	});
	const billing = new BillingSyncService({
		database,
		logger: workerLogger,
		repository,
		workerClientFor
	});

	return new ImageWorkerRuntime({
		billing,
		cleanup,
		closeDatabase: () => closeDbPool(database),
		closeQueue: () => closeImageGenerationQueue(queue),
		closeQueueConnection: () => closeRedisConnection(queueConnection),
		closeWorkerConnection: () => closeWorkerRedisConnection(workerConnection),
		coordinator,
		execution,
		logger: workerLogger,
		preflight: () => preflightWorkerResources(config, workerConnection),
		worker
	});
}

export interface WorkerSignalTarget {
	exitCode?: number | string;
	off(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
	once(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
}

export interface WorkerSignalController {
	readonly done: Promise<void>;
	readonly stopping: boolean;
	dispose(): void;
	shutdown(signal: 'SIGINT' | 'SIGTERM'): Promise<void>;
}

export function installWorkerSignalHandlers(
	runtime: Pick<ImageWorkerRuntime, 'stop'>,
	options: {
		logger?: ImageWorkerRuntimeLogger;
		target?: WorkerSignalTarget;
	} = {}
): WorkerSignalController {
	const logger = options.logger ?? defaultLogger;
	const target = options.target ?? (process as WorkerSignalTarget);
	const never = new Promise<void>(() => undefined);
	let shutdownPromise: Promise<void> | undefined;

	const shutdown = (signal: 'SIGINT' | 'SIGTERM'): Promise<void> => {
		if (shutdownPromise) return shutdownPromise;
		logger.info(
			{ component: 'image-worker', event: 'worker.shutdown_requested', signal },
			'Image Worker shutdown requested'
		);
		shutdownPromise = runtime.stop().catch(() => {
			target.exitCode = 1;
			logger.warn(
				{ component: 'image-worker', event: 'worker.shutdown_failed' },
				'Image Worker shutdown did not complete cleanly'
			);
			throw new ImageWorkerRuntimeShutdownError();
		});
		void shutdownPromise.catch(() => undefined);
		return shutdownPromise;
	};
	const onSigterm = (): void => {
		void shutdown('SIGTERM');
	};
	const onSigint = (): void => {
		void shutdown('SIGINT');
	};
	target.once('SIGTERM', onSigterm);
	target.once('SIGINT', onSigint);

	return {
		get done() {
			return shutdownPromise ?? never;
		},
		get stopping() {
			return shutdownPromise !== undefined;
		},
		dispose() {
			target.off('SIGTERM', onSigterm);
			target.off('SIGINT', onSigint);
		},
		shutdown
	};
}
