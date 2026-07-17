import { randomUUID } from 'node:crypto';

import type { FileStorage } from '../storage';
import type {
	CleanupClaim,
	CleanupMaintenanceStream,
	CleanupRepository,
	DueCleanupResult,
	StorageAccountDiscrepancy
} from './cleanup-repository';

export const DEFAULT_CLEANUP_INTERVAL_MS = 30_000;
export const DEFAULT_CLEANUP_LEASE_MS = 120_000;
export const DEFAULT_CLEANUP_BATCH_SIZE = 100;
export const ORPHAN_MINIMUM_AGE_MS = 24 * 60 * 60 * 1_000;

const CLEANUP_CONCURRENCY = 4;
const FAILURE_BASE_DELAY_MS = 15_000;
const FAILURE_MAX_DELAY_MS = 60 * 60 * 1_000;
const MAX_INTERVAL_MS = 24 * 60 * 60 * 1_000;

type CleanupStorage = Pick<
	FileStorage,
	'delete' | 'deleteEmptyDirectory' | 'deleteTemporary' | 'listObjects'
>;
type CleanupRepositoryContract = Pick<
	CleanupRepository,
		| 'abandonMaintenanceCursor'
		| 'advanceMaintenanceCursor'
		| 'claim'
		| 'claimMaintenanceCursor'
		| 'complete'
		| 'fail'
		| 'pruneExpiredRetrySourceLeases'
		| 'reconcileStorageAccountsPage'
		| 'referencedKeys'
		| 'renew'
		| 'renewMaintenanceCursor'
		| 'scheduleDue'
>;

export interface CleanupLogger {
	warn(fields: object, message: string): void;
}

export interface ImageCleanupCoordinatorOptions {
	batchSize?: number;
	intervalMs?: number;
	leaseDurationMs?: number;
	leaseId?: () => string;
	logger: CleanupLogger;
	now?: () => Date;
	repository: CleanupRepositoryContract;
	storage: CleanupStorage;
}

export interface CleanupCycleResult extends DueCleanupResult {
	accountDiscrepancies: number;
	accountReconcileFailures: number;
	claimed: number;
	completed: number;
	deferred: number;
	emptyDirectoriesDeleted: number;
	orphansDeleted: number;
	orphansExamined: number;
	retryLeasesPruned: number;
	stale: number;
	storageAccountsExamined: number;
	temporaryDeleted: number;
}

function positiveInteger(value: number | undefined, fallback: number, field: string): number {
	const selected = value ?? fallback;
	if (!Number.isSafeInteger(selected) || selected < 1 || selected > MAX_INTERVAL_MS) {
		throw new RangeError(`${field} is invalid`);
	}
	return selected;
}

function batchSize(value: number | undefined): number {
	const selected = value ?? DEFAULT_CLEANUP_BATCH_SIZE;
	if (!Number.isSafeInteger(selected) || selected < 1 || selected > 1_000) {
		throw new RangeError('Cleanup batch size is invalid');
	}
	return selected;
}

function backoff(attempt: number): number {
	const safeAttempt = Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 1;
	return Math.min(FAILURE_MAX_DELAY_MS, FAILURE_BASE_DELAY_MS * 2 ** Math.min(8, safeAttempt - 1));
}

function emptyCycle(): CleanupCycleResult {
	return {
		accountDiscrepancies: 0,
		accountReconcileFailures: 0,
		claimed: 0,
		completed: 0,
		deferred: 0,
		emptyDirectoriesDeleted: 0,
		inputs: 0,
		orphansDeleted: 0,
		orphansExamined: 0,
		results: 0,
		retryLeasesPruned: 0,
		stale: 0,
		storageAccountsExamined: 0,
		temporaryDeleted: 0
	};
}

export class ImageCleanupCoordinator {
	readonly #batchSize: number;
	readonly #intervalMs: number;
	readonly #leaseDurationMs: number;
	readonly #leaseId: () => string;
	readonly #logger: CleanupLogger;
	readonly #now: () => Date;
	readonly #repository: CleanupRepositoryContract;
	readonly #storage: CleanupStorage;
	#activeCycle: Promise<CleanupCycleResult> | undefined;
	#scheduledRun: Promise<void> | undefined;
	#started = false;
	#stopped = false;
	#stopPromise: Promise<void> | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: ImageCleanupCoordinatorOptions) {
		this.#batchSize = batchSize(options.batchSize);
		this.#intervalMs = positiveInteger(
			options.intervalMs,
			DEFAULT_CLEANUP_INTERVAL_MS,
			'Cleanup interval'
		);
		this.#leaseDurationMs = positiveInteger(
			options.leaseDurationMs,
			DEFAULT_CLEANUP_LEASE_MS,
			'Cleanup lease duration'
		);
		if (this.#leaseDurationMs < 1_000 || this.#leaseDurationMs > 30 * 60 * 1_000) {
			throw new RangeError('Cleanup lease duration is invalid');
		}
		this.#leaseId = options.leaseId ?? randomUUID;
		this.#logger = options.logger;
		this.#now = options.now ?? (() => new Date());
		this.#repository = options.repository;
		this.#storage = options.storage;
	}

	start(): void {
		if (this.#stopped) throw new Error('Image cleanup coordinator is stopped');
		if (this.#started) return;
		this.#started = true;
		this.#schedule(0);
	}

	runOnce(): Promise<CleanupCycleResult> {
		if (this.#activeCycle) return this.#activeCycle;
		const cycle = this.#executeCycle();
		this.#activeCycle = cycle;
		const clear = (): void => {
			if (this.#activeCycle === cycle) this.#activeCycle = undefined;
		};
		void cycle.then(clear, clear);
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
			const clear = (): void => {
				if (this.#scheduledRun === scheduled) this.#scheduledRun = undefined;
			};
			void scheduled.then(clear, clear);
		}, delayMs);
	}

	async #runScheduled(): Promise<void> {
		try {
			await this.runOnce();
		} catch {
			this.#logger.warn(
				{ component: 'image-cleanup', event: 'cleanup.cycle_failed' },
				'Image cleanup cycle failed'
			);
		} finally {
			this.#schedule(this.#intervalMs);
		}
	}

	async #executeCycle(): Promise<CleanupCycleResult> {
		const result = emptyCycle();
		result.retryLeasesPruned = await this.#repository.pruneExpiredRetrySourceLeases(
			this.#batchSize
		);
		const due = await this.#repository.scheduleDue(this.#batchSize);
		result.inputs = due.inputs;
		result.results = due.results;
		let remaining = this.#batchSize;
		while (remaining > 0) {
			const leaseId = this.#leaseId();
			const claims = await this.#repository.claim({
				leaseDurationMs: this.#leaseDurationMs,
				leaseId,
				limit: Math.min(CLEANUP_CONCURRENCY, remaining)
			});
			if (claims.length === 0) break;
			result.claimed += claims.length;
			remaining -= claims.length;
			const outcomes = await Promise.all(
				claims.map((claim) => this.#processClaim(claim, leaseId))
			);
			for (const outcome of outcomes) result[outcome] += 1;
		}

		const orphanResult = await this.#cleanupOrphans();
		result.orphansDeleted = orphanResult.deleted;
		result.orphansExamined = orphanResult.examined;
		result.temporaryDeleted = orphanResult.temporaryDeleted;
		result.emptyDirectoriesDeleted = orphanResult.emptyDirectoriesDeleted;
		const accountResult = await this.#reconcileStorageAccounts();
		result.accountDiscrepancies = accountResult.discrepancies;
		result.accountReconcileFailures = accountResult.failures;
		result.storageAccountsExamined = accountResult.examined;
		return result;
	}

	async #processClaim(
		claim: CleanupClaim,
		leaseId: string
	): Promise<'completed' | 'deferred' | 'stale'> {
		let renewal: Promise<void> | undefined;
		let leaseLost = false;
		const renewalTimer = setInterval(() => {
			if (renewal) return;
			renewal = this.#repository
				.renew(claim, leaseId, this.#leaseDurationMs)
				.then((renewed) => {
					if (!renewed) leaseLost = true;
				})
				.catch(() => {
					leaseLost = true;
				})
				.finally(() => {
					renewal = undefined;
				});
		}, Math.max(250, Math.floor(this.#leaseDurationMs / 3)));
		const stopRenewal = async (): Promise<void> => {
			clearInterval(renewalTimer);
			if (renewal) await renewal;
		};
		try {
			await this.#storage.delete(claim.storageKey);
		} catch {
			await stopRenewal();
			if (leaseLost) return 'stale';
			try {
				await this.#repository.fail(claim, leaseId, backoff(claim.attempt));
			} catch {
				// The lease expires and makes the row claimable after a process or DB failure.
			}
			return 'deferred';
		}
		await stopRenewal();
		if (leaseLost) return 'stale';
		try {
			return (await this.#repository.complete(claim, leaseId)) ? 'completed' : 'stale';
		} catch {
			// The file is already gone. A later retry treats ENOENT as success and
			// repeats the transactional quota settlement.
			return 'deferred';
		}
	}

	async #cleanupOrphans(): Promise<{
		deleted: number;
		emptyDirectoriesDeleted: number;
		examined: number;
		temporaryDeleted: number;
	}> {
		const result = await this.#withMaintenanceCursor('orphan', async (cursor) => {
			const page = await this.#storage.listObjects({
				after: cursor ?? undefined,
				limit: this.#batchSize
			});
			const cutoff = this.#now().getTime() - ORPHAN_MINIMUM_AGE_MS;
			const candidates = page.objects.filter((object) => object.mtimeMs <= cutoff);
			const referenced = await this.#repository.referencedKeys(
				candidates.map((object) => object.key)
			);
			let deleted = 0;
			let emptyDirectoriesDeleted = 0;
			let temporaryDeleted = 0;
			for (const candidate of candidates) {
				if (referenced.has(candidate.key)) continue;
				try {
					await this.#storage.delete(candidate.key);
					deleted += 1;
				} catch {
					this.#logger.warn(
						{ component: 'image-cleanup', event: 'cleanup.orphan_delete_failed' },
						'Orphan image cleanup was deferred'
					);
				}
			}
			for (const temporary of page.temporaryObjects) {
				if (temporary.mtimeMs > cutoff) continue;
				try {
					await this.#storage.deleteTemporary(temporary.relativePath);
					temporaryDeleted += 1;
				} catch {
					this.#logger.warn(
						{ component: 'image-cleanup', event: 'cleanup.temporary_delete_failed' },
						'Temporary image cleanup was deferred'
					);
				}
			}
			for (const directory of page.emptyDirectories) {
				if (directory.mtimeMs > cutoff) continue;
				try {
					if (await this.#storage.deleteEmptyDirectory(directory.relativePath)) {
						emptyDirectoriesDeleted += 1;
					}
				} catch {
					this.#logger.warn(
						{ component: 'image-cleanup', event: 'cleanup.empty_directory_delete_failed' },
						'Empty image directory cleanup was deferred'
					);
				}
			}
			return {
				nextCursor: page.nextAfter,
				value: {
					deleted,
					emptyDirectoriesDeleted,
					examined:
						page.objects.length + page.temporaryObjects.length + page.emptyDirectories.length,
					temporaryDeleted
				}
			};
		});
		return result ?? {
			deleted: 0,
			emptyDirectoriesDeleted: 0,
			examined: 0,
			temporaryDeleted: 0
		};
	}

	async #reconcileStorageAccounts(): Promise<{
		discrepancies: number;
		examined: number;
		failures: number;
	}> {
		const result = await this.#withMaintenanceCursor('storage_account', async (cursor) => {
			const page = await this.#repository.reconcileStorageAccountsPage({
				after: cursor,
				limit: this.#batchSize
			});
			this.#logDiscrepancies(page.discrepancies);
			if (page.failures > 0) {
				this.#logger.warn(
					{
						component: 'image-cleanup',
						event: 'cleanup.storage_account_reconcile_failed',
						failures: page.failures
					},
					'Some storage accounts could not be reconciled in this pass'
				);
			}
			return {
				nextCursor: page.nextAfter,
				value: {
					discrepancies: page.discrepancies.length,
					examined: page.examined,
					failures: page.failures
				}
			};
		});
		return result ?? { discrepancies: 0, examined: 0, failures: 0 };
	}

	async #withMaintenanceCursor<T>(
		stream: CleanupMaintenanceStream,
		operation: (cursor: string | null) => Promise<{ nextCursor: string | null; value: T }>
	): Promise<T | null> {
		const claim = await this.#repository.claimMaintenanceCursor({
			leaseDurationMs: this.#leaseDurationMs,
			leaseId: this.#leaseId(),
			stream
		});
		if (!claim) return null;
		let renewal: Promise<void> | undefined;
		let leaseLost = false;
		const renewalTimer = setInterval(() => {
			if (renewal) return;
			renewal = this.#repository
				.renewMaintenanceCursor(claim, this.#leaseDurationMs)
				.then((renewed) => {
					if (!renewed) leaseLost = true;
				})
				.catch(() => {
					leaseLost = true;
				})
				.finally(() => {
					renewal = undefined;
				});
		}, Math.max(250, Math.floor(this.#leaseDurationMs / 3)));
		const stopRenewal = async (): Promise<void> => {
			clearInterval(renewalTimer);
			if (renewal) await renewal;
		};
		try {
			const output = await operation(claim.cursor);
			await stopRenewal();
			if (leaseLost) return null;
			return (await this.#repository.advanceMaintenanceCursor(claim, output.nextCursor))
				? output.value
				: null;
		} catch (error) {
			await stopRenewal();
			try {
				await this.#repository.abandonMaintenanceCursor(claim);
			} catch {
				// Expiry recovers a cursor if explicit abandonment cannot reach PostgreSQL.
			}
			throw error;
		}
	}

	#logDiscrepancies(discrepancies: readonly StorageAccountDiscrepancy[]): void {
		for (const discrepancy of discrepancies) {
			this.#logger.warn(
				{
					component: 'image-cleanup',
						event: 'cleanup.storage_account_reconciled',
					user_id: discrepancy.userId
				},
				'Storage account was reconciled to authoritative metadata'
			);
		}
	}
}
