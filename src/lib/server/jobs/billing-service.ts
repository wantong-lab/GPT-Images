import { randomUUID } from 'node:crypto';

import type { Pool } from 'pg';

import type { BillingClaim, ExecutionRepository } from './execution-repository';
import type { NewApiWorkerClient } from '../new-api/worker-client';
import { validateInternalBaseUrl } from '../security/urls';

export const DEFAULT_BILLING_SYNC_INTERVAL_MS = 15_000;
export const DEFAULT_BILLING_SYNC_LEASE_MS = 60_000;
export const DEFAULT_BILLING_SYNC_BATCH_SIZE = 4;

const NOT_FOUND_BASE_DELAY_MS = 30_000;
const NOT_FOUND_MAX_DELAY_MS = 60 * 60 * 1_000;
const TEMPORARY_BASE_DELAY_MS = 15_000;
const TEMPORARY_MAX_DELAY_MS = 15 * 60 * 1_000;
const MAX_BATCH_SIZE = 1_000;
const MAX_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const MAX_LEASE_MS = 30 * 60 * 1_000;
const BILLING_LOOKUP_CONCURRENCY = 4;
const RECORD_WORST_CASE_MS = 30_000;
const LEASE_SAFETY_MS = 20_000;

type BillingRepository = Pick<
	ExecutionRepository,
	'claimBilling' | 'completeBilling' | 'deferBilling'
>;
type BillingWorkerClient = Pick<NewApiWorkerClient, 'lookupBilling'>;

export interface BillingSyncLogger {
	warn(fields: object, message: string): void;
}

export interface BillingSyncServiceOptions {
	batchSize?: number;
	database: Pick<Pool, 'query'>;
	intervalMs?: number;
	leaseDurationMs?: number;
	leaseId?: () => string;
	logger: BillingSyncLogger;
	repository: BillingRepository;
	workerClientFor(baseUrl: string, integrationRevision: number): BillingWorkerClient;
}

export interface BillingSyncCycleResult {
	claimed: number;
	configured: boolean;
	deferred: number;
	failed: number;
	found: number;
	notFound: number;
	stale: number;
}

type BillingRecordOutcome = 'deferred' | 'failed' | 'found' | 'notFound' | 'stale';

function positiveInteger(value: number | undefined, fallback: number, field: string): number {
	const selected = value ?? fallback;
	if (!Number.isSafeInteger(selected) || selected < 1 || selected > MAX_INTERVAL_MS) {
		throw new RangeError(`${field} is invalid`);
	}
	return selected;
}

function batchSize(value: number | undefined): number {
	const selected = value ?? DEFAULT_BILLING_SYNC_BATCH_SIZE;
	if (!Number.isSafeInteger(selected) || selected < 1 || selected > MAX_BATCH_SIZE) {
		throw new RangeError('Billing batch size is invalid');
	}
	return selected;
}

function backoff(attempt: number, baseMs: number, maximumMs: number): number {
	const safeAttempt = Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 1;
	const exponent = Math.min(20, safeAttempt - 1);
	return Math.min(maximumMs, baseMs * 2 ** exponent);
}

function emptyCycle(configured: boolean): BillingSyncCycleResult {
	return {
		claimed: 0,
		configured,
		deferred: 0,
		failed: 0,
		found: 0,
		notFound: 0,
		stale: 0
	};
}

export class BillingSyncService {
	readonly #batchSize: number;
	readonly #database: BillingSyncServiceOptions['database'];
	readonly #intervalMs: number;
	readonly #leaseDurationMs: number;
	readonly #leaseId: () => string;
	readonly #logger: BillingSyncLogger;
	readonly #repository: BillingRepository;
	readonly #workerClientFor: BillingSyncServiceOptions['workerClientFor'];
	#activeCycle: Promise<BillingSyncCycleResult> | undefined;
	#scheduledRun: Promise<void> | undefined;
	#started = false;
	#stopped = false;
	#stopPromise: Promise<void> | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: BillingSyncServiceOptions) {
		this.#database = options.database;
		this.#intervalMs = positiveInteger(
			options.intervalMs,
			DEFAULT_BILLING_SYNC_INTERVAL_MS,
			'Billing sync interval'
		);
		this.#leaseDurationMs = positiveInteger(
			options.leaseDurationMs,
			DEFAULT_BILLING_SYNC_LEASE_MS,
			'Billing lease duration'
		);
		if (this.#leaseDurationMs < 1_000 || this.#leaseDurationMs > MAX_LEASE_MS) {
			throw new RangeError('Billing lease duration is invalid');
		}
		this.#batchSize = batchSize(options.batchSize);
		const supportedWaves = Math.floor(
			(this.#leaseDurationMs - LEASE_SAFETY_MS) / RECORD_WORST_CASE_MS
		);
		if (
			supportedWaves < 1 ||
			this.#batchSize > supportedWaves * BILLING_LOOKUP_CONCURRENCY
		) {
			throw new RangeError('Billing batch size cannot complete within the lease');
		}
		this.#leaseId = options.leaseId ?? randomUUID;
		this.#logger = options.logger;
		this.#repository = options.repository;
		this.#workerClientFor = options.workerClientFor;
	}

	start(): void {
		if (this.#stopped) throw new Error('Billing sync service is stopped');
		if (this.#started) return;
		this.#started = true;
		this.#schedule(0);
	}

	runOnce(): Promise<BillingSyncCycleResult> {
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
				{ component: 'billing-sync', event: 'billing.cycle_failed' },
				'Billing synchronization cycle failed'
			);
		} finally {
			this.#schedule(this.#intervalMs);
		}
	}

	async #loadCurrentConfiguration(): Promise<Readonly<{ baseUrl: string; revision: number }> | null> {
		const result = await this.#database.query<{ revision: unknown; value: unknown }>(
			`SELECT revision::text, worker_url AS value
			 FROM current_integration_configuration
			 WHERE availability = 'available'`
		);
		const row = result.rows[0];
		const revision = typeof row?.revision === 'string' ? Number(row.revision) : Number.NaN;
		if (
			result.rows.length !== 1 ||
			typeof row?.value !== 'string' ||
			!Number.isSafeInteger(revision) ||
			revision <= 0
		) {
			return null;
		}
		try {
			return { baseUrl: validateInternalBaseUrl(row.value), revision };
		} catch {
			return null;
		}
	}

	async #executeCycle(): Promise<BillingSyncCycleResult> {
		const configured = await this.#loadCurrentConfiguration();
		if (!configured) {
			this.#logger.warn(
				{ component: 'billing-sync', event: 'billing.configuration_unavailable' },
				'Billing synchronization is waiting for a valid internal endpoint'
			);
			return emptyCycle(false);
		}

		const leaseId = this.#leaseId();
		const claims = await this.#repository.claimBilling({
			leaseDurationMs: this.#leaseDurationMs,
			leaseId,
			limit: this.#batchSize
		});
		const result = emptyCycle(true);
		result.claimed = claims.length;
		const outcomes: BillingRecordOutcome[] = [];
		let cursor = 0;
		const processNext = async (): Promise<void> => {
			for (;;) {
				const index = cursor;
				cursor += 1;
				const claim = claims[index];
				if (!claim) return;
					outcomes[index] = await this.#processRecord(
						configured.baseUrl,
						configured.revision,
						leaseId,
						claim
					);
			}
		};
		await Promise.all(
			Array.from(
				{ length: Math.min(BILLING_LOOKUP_CONCURRENCY, claims.length) },
				() => processNext()
			)
		);
		for (const outcome of outcomes) {
			result[outcome] += 1;
		}
		return result;
	}

	async #processRecord(
		baseUrl: string,
		integrationRevision: number,
		leaseId: string,
		claim: BillingClaim
	): Promise<BillingRecordOutcome> {
		let lookup;
		try {
			lookup = await this.#workerClientFor(baseUrl, integrationRevision).lookupBilling({
				requestId: claim.requestId,
				tokenId: claim.tokenId,
				userId: claim.newApiUserId
			});
		} catch {
			return this.#deferTemporary(claim, leaseId, 'billing.lookup_deferred');
		}

		try {
			if (lookup.status === 'found') {
				const completed = await this.#repository.completeBilling({
					consumeQuota: lookup.consumeQuota,
					leaseId,
					model: lookup.model,
					recordId: claim.id,
					refundQuota: lookup.refundQuota,
					status: 'found'
				});
				return completed ? 'found' : 'stale';
			}

			const completed = await this.#repository.completeBilling({
				leaseId,
				nextLookupDelayMs: backoff(
					claim.lookupAttempts,
					NOT_FOUND_BASE_DELAY_MS,
					NOT_FOUND_MAX_DELAY_MS
				),
				recordId: claim.id,
				status: 'not_found'
			});
			return completed ? 'notFound' : 'stale';
		} catch {
			return this.#deferTemporary(claim, leaseId, 'billing.persistence_deferred');
		}
	}

	async #deferTemporary(
		claim: BillingClaim,
		leaseId: string,
		event: string
	): Promise<BillingRecordOutcome> {
		try {
			const deferred = await this.#repository.deferBilling({
				leaseId,
				nextLookupDelayMs: backoff(
					claim.lookupAttempts,
					TEMPORARY_BASE_DELAY_MS,
					TEMPORARY_MAX_DELAY_MS
				),
				recordId: claim.id
			});
			if (!deferred) return 'stale';
			this.#logger.warn(
				{ component: 'billing-sync', event, record_id: claim.id },
				'Billing synchronization was deferred'
			);
			return 'deferred';
		} catch {
			this.#logger.warn(
				{ component: 'billing-sync', event: 'billing.defer_failed', record_id: claim.id },
				'Billing synchronization could not persist its retry schedule'
			);
			return 'failed';
		}
	}
}
