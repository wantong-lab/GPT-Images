import { randomUUID } from 'node:crypto';

import * as z from 'zod';

import { HmacHttpError } from '../new-api/hmac-client';
import {
	type ModelReadinessClaim,
	type ModelReadinessRepository
} from './model-readiness-repository';

const MODEL_READINESS_PATH = '/api/image-internal/v1/integration/model-readiness';
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 60_000;
const MAX_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const MAX_LEASE_MS = 30 * 60 * 1_000;
const MAX_BATCH_SIZE = 100;

export const DEFAULT_MODEL_READINESS_INTERVAL_MS = 15_000;
export const DEFAULT_MODEL_READINESS_LEASE_MS = 30_000;
export const DEFAULT_MODEL_READINESS_BATCH_SIZE = 8;

const readinessResponseSchema = z
	.object({
		catalog_version: z.number().int().nonnegative(),
		enabled_model_count: z.number().int().nonnegative(),
		integration_revision: z.number().int().positive(),
		ready: z.boolean(),
		valid_until: z.iso.datetime({ offset: true })
	})
	.refine((value) => value.ready === (value.enabled_model_count > 0));

type ReadinessRepository = Pick<
	ModelReadinessRepository,
	| 'claim'
	| 'cleanupTerminal'
	| 'ensureHeartbeat'
	| 'markDelivered'
	| 'markFailed'
	| 'scheduleRetry'
	| 'sweepStale'
>;

export interface ModelReadinessClient {
	putJson(path: string, payload: unknown): Promise<unknown>;
}

export interface ModelReadinessLogger {
	warn(fields: object, message: string): void;
}

export interface ModelReadinessDispatcherOptions {
	batchSize?: number;
	clientFor(baseUrl: string, integrationRevision: number): ModelReadinessClient;
	intervalMs?: number;
	leaseDurationMs?: number;
	leaseOwner?: () => string;
	logger: ModelReadinessLogger;
	now?: () => Date;
	random?: () => number;
	repository: ReadinessRepository;
}

export interface ModelReadinessCycleResult {
	claimed: number;
	delivered: number;
	failed: number;
	heartbeatCreated: boolean;
	retried: number;
	stale: number;
	staleSwept: number;
	terminalCleaned: number;
}

type DeliveryOutcome = 'delivered' | 'failed' | 'retried' | 'stale';

class InvalidReadinessResponseError extends Error {
	constructor() {
		super('New API returned an invalid model readiness response');
		this.name = 'InvalidReadinessResponseError';
	}
}

function positiveInteger(value: number | undefined, fallback: number, field: string): number {
	const selected = value ?? fallback;
	if (!Number.isSafeInteger(selected) || selected < 1 || selected > MAX_INTERVAL_MS) {
		throw new RangeError(`${field} is invalid`);
	}
	return selected;
}

function batchSize(value: number | undefined): number {
	const selected = value ?? DEFAULT_MODEL_READINESS_BATCH_SIZE;
	if (!Number.isSafeInteger(selected) || selected < 1 || selected > MAX_BATCH_SIZE) {
		throw new RangeError('Readiness batch size is invalid');
	}
	return selected;
}

export function modelReadinessRetryDelayMs(
	attempt: number,
	random: () => number = Math.random
): number {
	const safeAttempt = Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 1;
	const maximum = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(10, safeAttempt - 1));
	const sampled = random();
	const unit = Number.isFinite(sampled) ? Math.max(0, Math.min(1, sampled)) : 0;
	return Math.max(1, Math.floor(maximum * (0.5 + unit / 2)));
}

function retryable(error: unknown): boolean {
	if (!(error instanceof HmacHttpError)) return true;
	return (
		error.status === 401 ||
		error.status === 403 ||
		error.status === 404 ||
		error.status === 408 ||
		error.status === 425 ||
		error.status === 429 ||
		error.status >= 500
	);
}

function payload(claim: ModelReadinessClaim): Readonly<Record<string, unknown>> {
	return {
		event_id: claim.eventId,
		integration_revision: claim.integrationRevision,
		catalog_version: claim.catalogVersion,
		enabled_model_count: claim.enabledModelCount,
		ready: claim.ready,
		generated_at: claim.generatedAt.toISOString(),
		valid_until: claim.validUntil.toISOString()
	};
}

function validateResponse(value: unknown, claim: ModelReadinessClaim): void {
	const parsed = readinessResponseSchema.safeParse(value);
	if (!parsed.success) throw new InvalidReadinessResponseError();
	const response = parsed.data;
	if (
		response.integration_revision !== claim.integrationRevision ||
		response.catalog_version < claim.catalogVersion ||
		(response.catalog_version === claim.catalogVersion &&
			(response.enabled_model_count !== claim.enabledModelCount || response.ready !== claim.ready))
	) {
		throw new InvalidReadinessResponseError();
	}
	const validUntil = new Date(response.valid_until);
	if (!Number.isFinite(validUntil.getTime()) || validUntil.getTime() <= claim.generatedAt.getTime()) {
		throw new InvalidReadinessResponseError();
	}
	if (
		response.catalog_version === claim.catalogVersion &&
		Math.floor(validUntil.getTime() / 1_000) < Math.floor(claim.validUntil.getTime() / 1_000)
	) {
		throw new InvalidReadinessResponseError();
	}
}

export class ModelReadinessDispatcher {
	readonly #batchSize: number;
	readonly #clientFor: ModelReadinessDispatcherOptions['clientFor'];
	readonly #intervalMs: number;
	readonly #leaseDurationMs: number;
	readonly #leaseOwner: () => string;
	readonly #logger: ModelReadinessLogger;
	readonly #now: () => Date;
	readonly #random: () => number;
	readonly #repository: ReadinessRepository;
	#activeCycle: Promise<ModelReadinessCycleResult> | undefined;
	#scheduledRun: Promise<void> | undefined;
	#started = false;
	#stopped = false;
	#stopPromise: Promise<void> | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: ModelReadinessDispatcherOptions) {
		this.#batchSize = batchSize(options.batchSize);
		this.#clientFor = options.clientFor;
		this.#intervalMs = positiveInteger(
			options.intervalMs,
			DEFAULT_MODEL_READINESS_INTERVAL_MS,
			'Readiness interval'
		);
		this.#leaseDurationMs = positiveInteger(
			options.leaseDurationMs,
			DEFAULT_MODEL_READINESS_LEASE_MS,
			'Readiness lease duration'
		);
		if (this.#leaseDurationMs < 1_000 || this.#leaseDurationMs > MAX_LEASE_MS) {
			throw new RangeError('Readiness lease duration is invalid');
		}
		this.#leaseOwner = options.leaseOwner ?? randomUUID;
		this.#logger = options.logger;
		this.#now = options.now ?? (() => new Date());
		this.#random = options.random ?? Math.random;
		this.#repository = options.repository;
	}

	start(): void {
		if (this.#stopped) throw new Error('Model readiness dispatcher is stopped');
		if (this.#started) return;
		this.#started = true;
		this.#schedule(0);
	}

	runOnce(): Promise<ModelReadinessCycleResult> {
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
				{ component: 'model-readiness', event: 'model_readiness.cycle_failed' },
				'Model readiness delivery cycle failed'
			);
		} finally {
			this.#schedule(this.#intervalMs);
		}
	}

	async #executeCycle(): Promise<ModelReadinessCycleResult> {
		const cycleNow = this.#now();
		const heartbeatCreated = await this.#repository.ensureHeartbeat(cycleNow);
		const staleSwept = await this.#repository.sweepStale(cycleNow);
		const terminalCleaned = await this.#repository.cleanupTerminal(cycleNow);
		const owner = this.#leaseOwner();
		const claims = await this.#repository.claim({
			leaseOwner: owner,
			leaseUntil: new Date(cycleNow.getTime() + this.#leaseDurationMs),
			limit: this.#batchSize,
			now: cycleNow
		});
		const settled = await Promise.allSettled(claims.map((claim) => this.#deliver(claim)));
		const result: ModelReadinessCycleResult = {
			claimed: claims.length,
			delivered: 0,
			failed: 0,
			heartbeatCreated,
			retried: 0,
			stale: 0,
			staleSwept,
			terminalCleaned
		};
		let settlementFailed = false;
		for (const outcome of settled) {
			if (outcome.status === 'rejected') {
				settlementFailed = true;
				continue;
			}
			result[outcome.value] += 1;
		}
		if (settlementFailed) throw new Error('Model readiness settlement failed');
		return result;
	}

	async #deliver(claim: ModelReadinessClaim): Promise<DeliveryOutcome> {
		try {
			const response = await this.#clientFor(claim.webUrl, claim.integrationRevision).putJson(
				MODEL_READINESS_PATH,
				payload(claim)
			);
			validateResponse(response, claim);
			const delivered = await this.#repository.markDelivered({
				eventId: claim.eventId,
				leaseOwner: claim.leaseOwner,
				now: this.#now()
			});
			return delivered ? 'delivered' : 'stale';
		} catch (error) {
			let outcome: DeliveryOutcome;
			if (retryable(error)) {
				const failureNow = this.#now();
				const nextAttemptAt = new Date(
					failureNow.getTime() + modelReadinessRetryDelayMs(claim.attemptCount, this.#random)
				);
				const retryResult = await this.#repository.scheduleRetry({
					eventId: claim.eventId,
					leaseOwner: claim.leaseOwner,
					nextAttemptAt,
					now: failureNow
				});
				outcome = retryResult === 'retry' ? 'retried' : retryResult;
			} else {
				outcome = (await this.#repository.markFailed({
					eventId: claim.eventId,
					leaseOwner: claim.leaseOwner,
					now: this.#now()
				}))
					? 'failed'
					: 'stale';
			}
			this.#logger.warn(
				{
					attempt_count: claim.attemptCount,
					catalog_version: claim.catalogVersion,
					component: 'model-readiness',
					event: 'model_readiness.delivery_failed',
					event_id: claim.eventId,
					http_status: error instanceof HmacHttpError ? error.status : undefined,
					integration_revision: claim.integrationRevision,
					outcome
				},
				'Model readiness delivery failed'
			);
			return outcome;
		}
	}
}
