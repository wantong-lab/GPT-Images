import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	ModelReadinessDispatcher,
	modelReadinessRetryDelayMs
} from '$lib/server/integration/model-readiness-dispatcher';
import type { ModelReadinessClaim } from '$lib/server/integration/model-readiness-repository';
import { HmacHttpError } from '$lib/server/new-api/hmac-client';

const NOW = new Date('2026-07-18T10:00:00.000Z');
const OWNER = '11111111-1111-4111-8111-111111111111';
const EVENT_ID = '22222222-2222-4222-8222-222222222222';

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, reject, resolve };
}

function claim(overrides: Partial<ModelReadinessClaim> = {}): ModelReadinessClaim {
	return {
		attemptCount: 1,
		catalogVersion: 8,
		enabledModelCount: 1,
		eventId: EVENT_ID,
		generatedAt: NOW,
		integrationRevision: 7,
		leaseOwner: OWNER,
		ready: true,
		validUntil: new Date('2026-07-18T10:10:00.000Z'),
		webUrl: 'http://new-api:3000',
		...overrides
	};
}

function fixture(options: {
	claims?: ModelReadinessClaim[];
	putJson?: (path: string, payload: unknown) => Promise<unknown>;
} = {}) {
	const claims = options.claims ?? [claim()];
		const repository = {
			claim: vi.fn().mockResolvedValue(claims),
			cleanupTerminal: vi.fn().mockResolvedValue(3),
			ensureHeartbeat: vi.fn().mockResolvedValue(true),
		markDelivered: vi.fn().mockResolvedValue(true),
		markFailed: vi.fn().mockResolvedValue(true),
		scheduleRetry: vi.fn().mockResolvedValue('retry'),
		sweepStale: vi.fn().mockResolvedValue(2)
	};
	const putJson =
		options.putJson ??
		vi.fn().mockResolvedValue({
			catalog_version: 8,
			enabled_model_count: 1,
			integration_revision: 7,
			ready: true,
			valid_until: '2026-07-18T10:10:00Z'
		});
	const clientFor = vi.fn(() => ({ putJson }));
	const logger = { warn: vi.fn() };
	const dispatcher = new ModelReadinessDispatcher({
		clientFor,
		leaseOwner: () => OWNER,
		logger,
		now: () => NOW,
		random: () => 1,
		repository: repository as never
	});
	return { clientFor, dispatcher, logger, putJson, repository };
}

describe('model readiness dispatcher', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('creates a heartbeat, claims with a lease, sends the exact PUT payload and settles by owner', async () => {
		const current = fixture();

		await expect(current.dispatcher.runOnce()).resolves.toEqual({
			claimed: 1,
			delivered: 1,
			failed: 0,
			heartbeatCreated: true,
			retried: 0,
			stale: 0,
			staleSwept: 2,
			terminalCleaned: 3
		});

		expect(current.repository.ensureHeartbeat).toHaveBeenCalledWith(NOW);
		expect(current.repository.sweepStale).toHaveBeenCalledWith(NOW);
		expect(current.repository.cleanupTerminal).toHaveBeenCalledWith(NOW);
		expect(current.repository.claim).toHaveBeenCalledWith({
			leaseOwner: OWNER,
			leaseUntil: new Date('2026-07-18T10:00:30.000Z'),
			limit: 8,
			now: NOW
		});
		expect(current.clientFor).toHaveBeenCalledWith('http://new-api:3000', 7);
		expect(current.putJson).toHaveBeenCalledWith(
			'/api/image-internal/v1/integration/model-readiness',
			{
				catalog_version: 8,
				enabled_model_count: 1,
				event_id: EVENT_ID,
				generated_at: '2026-07-18T10:00:00.000Z',
				integration_revision: 7,
				ready: true,
				valid_until: '2026-07-18T10:10:00.000Z'
			}
		);
		expect(current.repository.markDelivered).toHaveBeenCalledWith({
			eventId: EVENT_ID,
			leaseOwner: OWNER,
			now: NOW
		});
	});

	it('accepts a response that proves New API already has a newer catalog', async () => {
		const current = fixture({
			putJson: vi.fn().mockResolvedValue({
				catalog_version: 9,
				enabled_model_count: 0,
				integration_revision: 7,
				ready: false,
				valid_until: '2026-07-18T10:09:00Z'
			})
		});

		await expect(current.dispatcher.runOnce()).resolves.toMatchObject({ delivered: 1 });
		expect(current.repository.scheduleRetry).not.toHaveBeenCalled();
	});

	it.each([
		[
			'a malformed response',
			vi.fn().mockResolvedValue({ catalog_version: 8 }),
			undefined
		],
		[
			'a same-version readiness mismatch',
			vi.fn().mockResolvedValue({
				catalog_version: 8,
				enabled_model_count: 0,
				integration_revision: 7,
				ready: false,
				valid_until: '2026-07-18T10:10:00Z'
			}),
			undefined
		],
		[
			'a same-version stale validity acknowledgement',
			vi.fn().mockResolvedValue({
				catalog_version: 8,
				enabled_model_count: 1,
				integration_revision: 7,
				ready: true,
				valid_until: '2026-07-18T10:09:59Z'
			}),
			undefined
		],
		['a temporary HTTP failure', vi.fn().mockRejectedValue(new HmacHttpError(503)), 503]
	] as const)('retries %s with bounded durable backoff', async (_name, putJson, status) => {
		const current = fixture({ claims: [claim({ attemptCount: 2 })], putJson });

		await expect(current.dispatcher.runOnce()).resolves.toMatchObject({ retried: 1 });
		expect(current.repository.scheduleRetry).toHaveBeenCalledWith({
			eventId: EVENT_ID,
			leaseOwner: OWNER,
			nextAttemptAt: new Date('2026-07-18T10:00:10.000Z'),
			now: NOW
		});
		expect(current.repository.markFailed).not.toHaveBeenCalled();
		expect(current.logger.warn).toHaveBeenCalledWith(
			expect.objectContaining({ http_status: status, outcome: 'retried' }),
			'Model readiness delivery failed'
		);
	});

	it('terminates a deterministic conflict without retrying the event', async () => {
		const current = fixture({ putJson: vi.fn().mockRejectedValue(new HmacHttpError(409)) });

		await expect(current.dispatcher.runOnce()).resolves.toMatchObject({ failed: 1 });
		expect(current.repository.markFailed).toHaveBeenCalledWith({
			eventId: EVENT_ID,
			leaseOwner: OWNER,
			now: NOW
		});
		expect(current.repository.scheduleRetry).not.toHaveBeenCalled();
	});

	it('reports a lost lease as stale instead of overwriting its new owner', async () => {
		const current = fixture();
		current.repository.markDelivered.mockResolvedValueOnce(false);

		await expect(current.dispatcher.runOnce()).resolves.toMatchObject({ stale: 1 });
		expect(current.repository.scheduleRetry).not.toHaveBeenCalled();
	});

	it('leaves an uncertain successful delivery leased when database settlement is unavailable', async () => {
		const current = fixture();
		current.repository.markDelivered.mockRejectedValueOnce(new Error('database unavailable'));
		current.repository.scheduleRetry.mockRejectedValueOnce(new Error('database unavailable'));

		await expect(current.dispatcher.runOnce()).rejects.toThrow('Model readiness settlement failed');
		expect(current.repository.markFailed).not.toHaveBeenCalled();
	});

	it('uses completion-based scheduling and stop waits for the active cycle', async () => {
		const current = fixture({ claims: [] });
		const heartbeat = deferred<boolean>();
		current.repository.ensureHeartbeat.mockImplementationOnce(() => heartbeat.promise);
		current.repository.ensureHeartbeat.mockResolvedValue(false);

		current.dispatcher.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(current.repository.ensureHeartbeat).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(current.repository.ensureHeartbeat).toHaveBeenCalledTimes(1);

		let stopped = false;
		const stopping = current.dispatcher.stop().then(() => {
			stopped = true;
		});
		await Promise.resolve();
		expect(stopped).toBe(false);
		heartbeat.resolve(false);
		await stopping;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(current.repository.ensureHeartbeat).toHaveBeenCalledTimes(1);
	});

	it('shares an in-flight manual cycle', async () => {
		const current = fixture({ claims: [] });
		const heartbeat = deferred<boolean>();
		current.repository.ensureHeartbeat.mockReturnValueOnce(heartbeat.promise);

		const first = current.dispatcher.runOnce();
		const second = current.dispatcher.runOnce();
		expect(first).toBe(second);
		heartbeat.resolve(false);
		await expect(first).resolves.toMatchObject({ claimed: 0 });
		expect(current.repository.ensureHeartbeat).toHaveBeenCalledOnce();
	});

	it('caps exponential retry delay and applies bounded jitter', () => {
		expect(modelReadinessRetryDelayMs(1, () => 0)).toBe(2_500);
		expect(modelReadinessRetryDelayMs(2, () => 1)).toBe(10_000);
		expect(modelReadinessRetryDelayMs(100, () => 1)).toBe(60_000);
	});
});
