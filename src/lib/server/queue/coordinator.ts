import type { Pool, PoolClient } from 'pg';

import { logger as defaultLogger, serializeError } from '../logger';
import type { ImageGenerationQueue } from './queue';

const COORDINATOR_LOCK_NAME = 'image-generation:queue-coordinator:v1';
export const DEFAULT_COORDINATOR_INTERVAL_MS = 15_000;

export interface CoordinatorLogger {
	warn(fields: object, message: string): void;
}

export interface ImageQueueCoordinatorOptions {
	database: Pick<Pool, 'connect'>;
	intervalMs?: number;
	loadGlobalConcurrency(client: PoolClient): Promise<number>;
	logger?: CoordinatorLogger;
	queue: Pick<ImageGenerationQueue, 'setGlobalConcurrency'>;
	reconcileQueued(client: PoolClient): Promise<unknown>;
	recoverExpired(client: PoolClient): Promise<unknown>;
}

export interface CoordinatorCycleResult {
	acquired: boolean;
}

function validatePositiveInteger(value: number, field: string): number {
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new RangeError(`${field} must be a positive safe integer`);
	}
	return value;
}

function lockResult(value: unknown, field: string): boolean {
	if (typeof value !== 'boolean') throw new Error(`PostgreSQL returned an invalid ${field} result`);
	return value;
}

export class ImageQueueCoordinator {
	readonly #database: ImageQueueCoordinatorOptions['database'];
	readonly #intervalMs: number;
	readonly #loadGlobalConcurrency: ImageQueueCoordinatorOptions['loadGlobalConcurrency'];
	readonly #logger: CoordinatorLogger;
	readonly #queue: ImageQueueCoordinatorOptions['queue'];
	readonly #reconcileQueued: ImageQueueCoordinatorOptions['reconcileQueued'];
	readonly #recoverExpired: ImageQueueCoordinatorOptions['recoverExpired'];
	#activeCycle: Promise<CoordinatorCycleResult> | undefined;
	#scheduledRun: Promise<void> | undefined;
	#started = false;
	#stopped = false;
	#stopPromise: Promise<void> | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: ImageQueueCoordinatorOptions) {
		this.#database = options.database;
		this.#intervalMs = validatePositiveInteger(
			options.intervalMs ?? DEFAULT_COORDINATOR_INTERVAL_MS,
			'Coordinator interval'
		);
		this.#loadGlobalConcurrency = options.loadGlobalConcurrency;
		this.#logger = options.logger ?? defaultLogger;
		this.#queue = options.queue;
		this.#reconcileQueued = options.reconcileQueued;
		this.#recoverExpired = options.recoverExpired;
	}

	start(): void {
		if (this.#stopped) throw new Error('Image queue coordinator is stopped');
		if (this.#started) return;
		this.#started = true;
		this.#schedule(0);
	}

	runOnce(): Promise<CoordinatorCycleResult> {
		if (this.#activeCycle) return this.#activeCycle;
		const cycle = this.#executeCycle();
		this.#activeCycle = cycle;
		const clearActiveCycle = (): void => {
			if (this.#activeCycle === cycle) this.#activeCycle = undefined;
		};
		void cycle.then(clearActiveCycle, clearActiveCycle);
		return cycle;
	}

	stop(): Promise<void> {
		if (this.#stopPromise) return this.#stopPromise;
		this.#stopped = true;
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
		this.#stopPromise = (async () => {
			if (this.#scheduledRun) await this.#scheduledRun;
			else if (this.#activeCycle) await this.#activeCycle;
		})();
		return this.#stopPromise;
	}

	#schedule(delayMs: number): void {
		if (this.#stopped) return;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			const scheduled = this.#runScheduled();
			this.#scheduledRun = scheduled;
			const clearScheduledRun = (): void => {
				if (this.#scheduledRun === scheduled) this.#scheduledRun = undefined;
			};
			void scheduled.then(clearScheduledRun, clearScheduledRun);
		}, delayMs);
	}

	async #runScheduled(): Promise<void> {
		try {
			await this.runOnce();
		} catch (error) {
			this.#logger.warn(
				{
					component: 'image-queue-coordinator',
					error: serializeError(error),
					event: 'queue.coordinator_cycle_failed'
				},
				'Image queue coordinator cycle failed'
			);
		} finally {
			this.#schedule(this.#intervalMs);
		}
	}

	async #executeCycle(): Promise<CoordinatorCycleResult> {
		const client = await this.#database.connect();
		let acquired = false;
		let destroyClient = false;
		let primaryError: unknown;
		let unlockError: unknown;
		let hasPrimaryError = false;
		let hasUnlockError = false;
		let result: CoordinatorCycleResult = { acquired: false };

		try {
			const lock = await client.query<{ acquired: boolean }>(
				`SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired`,
				[COORDINATOR_LOCK_NAME]
			);
			acquired = lockResult(lock.rows[0]?.acquired, 'advisory lock');
			if (acquired) {
				const concurrency = validatePositiveInteger(
					await this.#loadGlobalConcurrency(client),
					'Global Worker concurrency'
				);
				await this.#queue.setGlobalConcurrency(concurrency);
				await this.#recoverExpired(client);
				await this.#reconcileQueued(client);
				result = { acquired: true };
			}
		} catch (error) {
			hasPrimaryError = true;
			primaryError = error;
		}

		if (acquired) {
			try {
				const unlock = await client.query<{ unlocked: boolean }>(
					`SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked`,
					[COORDINATOR_LOCK_NAME]
				);
				if (!lockResult(unlock.rows[0]?.unlocked, 'advisory unlock')) {
					throw new Error('PostgreSQL coordinator advisory lock was not released');
				}
			} catch (error) {
				destroyClient = true;
				hasUnlockError = true;
				unlockError = error;
				if (hasPrimaryError) {
					this.#logger.warn(
						{
							component: 'image-queue-coordinator',
							error: serializeError(error),
							event: 'queue.coordinator_unlock_failed'
						},
						'Image queue coordinator lock cleanup failed'
					);
				}
			}
		}
		client.release(destroyClient);

		if (hasPrimaryError) throw primaryError;
		if (hasUnlockError) throw unlockError;
		return result;
	}
}
