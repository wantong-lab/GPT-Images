import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	BillingSyncService,
	type BillingSyncServiceOptions
} from '$lib/server/jobs/billing-service';
import type { BillingLookupResult } from '$lib/server/new-api/worker-client';

const leaseId = '11111111-1111-4111-8111-111111111111';
const recordId = '22222222-2222-4222-8222-222222222222';
const jobId = '33333333-3333-4333-8333-333333333333';
const requestId = 'img_44444444-4444-4444-8444-444444444444';

function fixture(overrides: Partial<BillingSyncServiceOptions> = {}) {
	const database = {
		query: vi.fn(async (): Promise<{ rows: { revision: unknown; value: unknown }[] }> => ({
			rows: [{ revision: '9', value: 'http://new-api:3000' }]
		}))
	};
	const repository = {
		claimBilling: vi.fn(async () => [
			{
				id: recordId,
				jobId,
				lookupAttempts: 1,
				model: 'gpt-image-1',
				newApiUserId: 42,
				requestId,
				tokenId: 7
			}
		]),
		completeBilling: vi.fn(async () => true),
		deferBilling: vi.fn(async () => true)
	};
	const workerClient = {
		lookupBilling: vi.fn(async (): Promise<BillingLookupResult> => ({
			consumeQuota: 120,
			model: 'gpt-image-1',
			netQuota: 70,
			refundQuota: 50,
			requestedAt: new Date('2026-07-17T00:00:00Z'),
			status: 'found' as const
		}))
	};
	const logger = { warn: vi.fn() };
	const options: BillingSyncServiceOptions = {
		database: database as never,
		intervalMs: 1_000,
		leaseId: () => leaseId,
		logger,
		repository: repository as never,
		workerClientFor: vi.fn(() => workerClient),
		...overrides
	};
	return {
		database,
		logger,
		options,
		repository,
		service: new BillingSyncService(options),
		workerClient
	};
}

describe('BillingSyncService', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('loads and validates the current database URL before leasing and records a found summary', async () => {
		const current = fixture();

		await expect(current.service.runOnce()).resolves.toEqual({
			claimed: 1,
			configured: true,
			deferred: 0,
			failed: 0,
			found: 1,
			notFound: 0,
			stale: 0
		});

		expect(current.database.query).toHaveBeenCalledWith(
			expect.stringContaining('current_integration_configuration')
		);
		expect(current.options.workerClientFor).toHaveBeenCalledWith('http://new-api:3000', 9);
		expect(current.repository.claimBilling).toHaveBeenCalledWith(
			expect.objectContaining({ leaseId })
		);
		expect(current.workerClient.lookupBilling).toHaveBeenCalledWith({
			requestId,
			tokenId: 7,
			userId: 42
		});
		expect(current.repository.completeBilling).toHaveBeenCalledWith({
			consumeQuota: 120,
			leaseId,
			model: 'gpt-image-1',
			recordId,
			refundQuota: 50,
			status: 'found'
		});
	});

	it('backs off a not-found record using its lease attempt count', async () => {
		const current = fixture();
		current.repository.claimBilling.mockResolvedValueOnce([
			{
				id: recordId,
				jobId,
				lookupAttempts: 3,
				model: 'gpt-image-1',
				newApiUserId: 42,
				requestId,
				tokenId: 7
			}
		]);
		current.workerClient.lookupBilling.mockResolvedValueOnce({ status: 'not_found' });

		await expect(current.service.runOnce()).resolves.toMatchObject({ notFound: 1 });
		expect(current.repository.completeBilling).toHaveBeenCalledWith({
			leaseId,
			nextLookupDelayMs: 120_000,
			recordId,
			status: 'not_found'
		});
	});

	it('persists a completed zero-charge lookup without replacing the recorded model', async () => {
		const current = fixture();
		current.workerClient.lookupBilling.mockResolvedValueOnce({
			consumeQuota: 0,
			model: null,
			netQuota: 0,
			refundQuota: 0,
			requestedAt: new Date('2026-07-17T00:00:00Z'),
			status: 'found'
		});

		await expect(current.service.runOnce()).resolves.toMatchObject({ found: 1 });
		expect(current.repository.completeBilling).toHaveBeenCalledWith({
			consumeQuota: 0,
			leaseId,
			model: null,
			recordId,
			refundQuota: 0,
			status: 'found'
		});
	});

	it('defers temporary lookup failures without logging a URL, secret, or raw error', async () => {
		const current = fixture();
		current.workerClient.lookupBilling.mockRejectedValueOnce(
			new Error('upstream http://new-api:3000 rejected sk-worker-secret-1234567890')
		);

		await expect(current.service.runOnce()).resolves.toMatchObject({ deferred: 1 });
		expect(current.repository.deferBilling).toHaveBeenCalledWith({
			leaseId,
			nextLookupDelayMs: 15_000,
			recordId
		});
		const logged = JSON.stringify(current.logger.warn.mock.calls);
		expect(logged).not.toContain('new-api');
		expect(logged).not.toContain('worker-secret');
		expect(logged).not.toContain('upstream');
	});

	it('bounds lookup concurrency so the claimed batch fits inside its lease', async () => {
		const current = fixture();
		const claim = current.repository.claimBilling.getMockImplementation()!;
		const single = (await claim())[0]!;
		current.repository.claimBilling.mockResolvedValueOnce(
			Array.from({ length: 8 }, (_, index) => ({
				...single,
				id: `${String(index + 1).padStart(8, '0')}-2222-4222-8222-222222222222`
			}))
		);
		let active = 0;
		let maximumActive = 0;
		current.workerClient.lookupBilling.mockImplementation(async () => {
			active += 1;
			maximumActive = Math.max(maximumActive, active);
			await new Promise((resolve) => setTimeout(resolve, 10));
			active -= 1;
			return { status: 'not_found' };
		});
		const service = new BillingSyncService({
			...current.options,
			batchSize: 8,
			leaseDurationMs: 120_000
		});

		const running = service.runOnce();
		await vi.runAllTimersAsync();
		await running;

		expect(maximumActive).toBe(4);
	});

	it('rejects a batch whose worst-case processing time exceeds the lease', () => {
		const current = fixture();

		expect(
			() => new BillingSyncService({ ...current.options, batchSize: 5, leaseDurationMs: 60_000 })
		).toThrow('cannot complete within the lease');
	});

	it.each([null, 'https://public.example.test/path', 'http://127.0.0.1:3000'])(
		'does not lease billing work when the current database URL is invalid: %s',
		async (value) => {
			const current = fixture();
			current.database.query.mockResolvedValueOnce({ rows: [{ revision: '9', value }] });

			await expect(current.service.runOnce()).resolves.toMatchObject({
				claimed: 0,
				configured: false
			});
			expect(current.repository.claimBilling).not.toHaveBeenCalled();
			expect(current.options.workerClientFor).not.toHaveBeenCalled();
		}
	);

	it('runs completion-based periodic cycles without overlap and stops cleanly', async () => {
		let release!: () => void;
		const blocked = new Promise<{ rows: { revision: string; value: string }[] }>((resolve) => {
			release = () => resolve({ rows: [{ revision: '9', value: 'http://new-api:3000' }] });
		});
		const current = fixture();
		current.database.query.mockImplementationOnce(() => blocked);

		current.service.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(current.database.query).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(current.database.query).toHaveBeenCalledOnce();

		release();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(999);
		expect(current.database.query).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(current.database.query).toHaveBeenCalledTimes(2);

		await current.service.stop();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(current.database.query).toHaveBeenCalledTimes(2);
	});
});
