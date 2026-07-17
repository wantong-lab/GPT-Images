import { describe, expect, it, vi } from 'vitest';

import {
	ImageCleanupCoordinator,
	ORPHAN_MINIMUM_AGE_MS,
	type CleanupLogger
} from '$lib/server/jobs/cleanup-service';
import type {
	CleanupClaim,
	CleanupRepository,
	StorageAccountDiscrepancy
} from '$lib/server/jobs/cleanup-repository';
import type { FileStorage, StorageObjectPage } from '$lib/server/storage';

const leaseId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const jobId = '33333333-3333-4333-8333-333333333333';
const imageId = '44444444-4444-4444-8444-444444444444';
const key = `users/${userId}/${jobId}/${imageId}.png`;
const now = new Date('2026-07-17T12:00:00.000Z');

function fixture() {
	const claim: CleanupClaim = {
		attempt: 1,
		id: imageId,
		jobId,
		kind: 'result' as const,
		sizeBytes: 25,
		storageKey: key,
		userId
	};
	const calls: string[] = [];
	let claimReturned = false;
	const repository = {
		abandonMaintenanceCursor: vi.fn<CleanupRepository['abandonMaintenanceCursor']>(async () => true),
		advanceMaintenanceCursor: vi.fn<CleanupRepository['advanceMaintenanceCursor']>(async () => true),
		claim: vi.fn<CleanupRepository['claim']>(async () => {
			if (claimReturned) return [];
			claimReturned = true;
			return [claim];
		}),
		claimMaintenanceCursor: vi.fn<CleanupRepository['claimMaintenanceCursor']>(async (input) => ({
			cursor: null,
			leaseId: input.leaseId,
			stream: input.stream
		})),
		complete: vi.fn(async () => {
			calls.push('quota.complete');
			return true;
		}),
		fail: vi.fn(async () => true),
		pruneExpiredRetrySourceLeases: vi.fn(async () => 0),
		reconcileStorageAccountsPage: vi.fn<CleanupRepository['reconcileStorageAccountsPage']>(
			async () => ({ discrepancies: [], examined: 0, failures: 0, nextAfter: null })
		),
		referencedKeys: vi.fn(async () => new Set<string>()),
		renew: vi.fn<CleanupRepository['renew']>(async () => true),
		renewMaintenanceCursor: vi.fn<CleanupRepository['renewMaintenanceCursor']>(async () => true),
		scheduleDue: vi.fn(async () => ({ inputs: 1, results: 1 }))
	};
	const storage = {
		delete: vi.fn(async () => {
			calls.push('storage.delete');
		}),
		deleteEmptyDirectory: vi.fn<FileStorage['deleteEmptyDirectory']>(async () => true),
		deleteTemporary: vi.fn<FileStorage['deleteTemporary']>(async () => undefined),
		listObjects: vi.fn<FileStorage['listObjects']>(async () => ({
			emptyDirectories: [],
			nextAfter: null,
			objects: [],
			temporaryObjects: []
		}))
	};
	const warn = vi.fn<CleanupLogger['warn']>();
	const logger: CleanupLogger = { warn };
	const service = new ImageCleanupCoordinator({
		leaseId: () => leaseId,
		logger,
		now: () => now,
		repository,
		storage
	});
	return { calls, claim, logger, repository, service, storage, warn };
}

describe('ImageCleanupCoordinator', () => {
	it('deletes the file before transactionally releasing its accounted bytes', async () => {
		const current = fixture();

		await expect(current.service.runOnce()).resolves.toMatchObject({
			claimed: 1,
			completed: 1,
			deferred: 0,
			inputs: 1,
			results: 1
		});

		expect(current.calls).toEqual(['storage.delete', 'quota.complete']);
		expect(current.repository.complete).toHaveBeenCalledWith(current.claim, leaseId);
	});

	it('prunes expired retry read leases in the same bounded maintenance cycle', async () => {
		const current = fixture();
		current.repository.pruneExpiredRetrySourceLeases.mockResolvedValueOnce(7);

		await expect(current.service.runOnce()).resolves.toMatchObject({ retryLeasesPruned: 7 });

		expect(current.repository.pruneExpiredRetrySourceLeases).toHaveBeenCalledWith(100);
	});

	it('keeps quota charged and schedules a bounded retry when physical deletion fails', async () => {
		const current = fixture();
		current.storage.delete.mockRejectedValueOnce(new Error('/private/storage/path'));

		await expect(current.service.runOnce()).resolves.toMatchObject({ completed: 0, deferred: 1 });

		expect(current.repository.complete).not.toHaveBeenCalled();
		expect(current.repository.fail).toHaveBeenCalledWith(current.claim, leaseId, 15_000);
		expect(JSON.stringify(current.warn.mock.calls)).not.toContain('/private/storage/path');
	});

	it('converges after a crash between physical deletion and database settlement', async () => {
		const current = fixture();
		current.repository.complete.mockRejectedValueOnce(new Error('connection lost after unlink'));

		await expect(current.service.runOnce()).resolves.toMatchObject({ completed: 0, deferred: 1 });
		expect(current.repository.fail).not.toHaveBeenCalled();
		expect(current.storage.delete).toHaveBeenCalledTimes(1);

		current.repository.claim.mockResolvedValueOnce([current.claim]);
		await expect(current.service.runOnce()).resolves.toMatchObject({ completed: 1, deferred: 0 });
		expect(current.storage.delete).toHaveBeenCalledTimes(2);
		expect(current.repository.complete).toHaveBeenCalledTimes(2);
	});

	it('renews an in-flight delete lease and stops renewal before settlement', async () => {
		vi.useFakeTimers();
		try {
			const current = fixture();
			let releaseDelete!: () => void;
			current.storage.delete.mockImplementationOnce(
				() =>
					new Promise<void>((resolve) => {
						releaseDelete = resolve;
					})
			);
			const cycle = current.service.runOnce();
			await vi.advanceTimersByTimeAsync(40_000);

			expect(current.repository.renew).toHaveBeenCalledWith(current.claim, leaseId, 120_000);
			expect(current.repository.complete).not.toHaveBeenCalled();
			releaseDelete();
			await expect(cycle).resolves.toMatchObject({ completed: 1 });
			expect(current.repository.complete).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		['a rejected renewal', () => Promise.reject(new Error('database unavailable'))],
		['a lease ownership loss', () => Promise.resolve(false)]
	] as const)('does not settle after %s', async (_name, renewResult) => {
		vi.useFakeTimers();
		try {
			const current = fixture();
			let releaseDelete!: () => void;
			current.repository.renew.mockImplementationOnce(renewResult);
			current.storage.delete.mockImplementationOnce(
				() =>
					new Promise<void>((resolve) => {
						releaseDelete = resolve;
					})
			);
			const service = new ImageCleanupCoordinator({
				leaseDurationMs: 1_000,
				leaseId: () => leaseId,
				logger: current.logger,
				now: () => now,
				repository: current.repository,
				storage: current.storage
			});
			const cycle = service.runOnce();
			await vi.advanceTimersByTimeAsync(334);
			expect(current.repository.renew).toHaveBeenCalledOnce();

			releaseDelete();
			await expect(cycle).resolves.toMatchObject({ completed: 0, deferred: 0, stale: 1 });
			expect(current.repository.complete).not.toHaveBeenCalled();
			expect(current.repository.fail).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it('waits for an in-flight renewal before settling a completed delete', async () => {
		vi.useFakeTimers();
		try {
			const current = fixture();
			let releaseDelete!: () => void;
			let resolveRenewal!: (renewed: boolean) => void;
			current.repository.renew.mockImplementationOnce(
				() =>
					new Promise<boolean>((resolve) => {
						resolveRenewal = resolve;
					})
			);
			current.storage.delete.mockImplementationOnce(
				() =>
					new Promise<void>((resolve) => {
						releaseDelete = resolve;
					})
			);
			const service = new ImageCleanupCoordinator({
				leaseDurationMs: 1_000,
				leaseId: () => leaseId,
				logger: current.logger,
				now: () => now,
				repository: current.repository,
				storage: current.storage
			});
			const cycle = service.runOnce();
			let settled = false;
			void cycle.then(() => {
				settled = true;
			});
			await vi.advanceTimersByTimeAsync(334);
			releaseDelete();
			await Promise.resolve();
			expect(settled).toBe(false);
			expect(current.repository.complete).not.toHaveBeenCalled();

			resolveRenewal(true);
			await expect(cycle).resolves.toMatchObject({ completed: 1, stale: 0 });
			expect(current.repository.complete).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	it('uses distinct leases for bounded cleanup waves', async () => {
		const current = fixture();
		const secondLeaseId = '99999999-9999-4999-8999-999999999999';
		const orphanLeaseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
		const accountLeaseId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
		const leases = [leaseId, secondLeaseId, orphanLeaseId, accountLeaseId];
		const claims = Array.from({ length: 6 }, (_, index) => ({
			...current.claim,
			id: `${index + 4}4444444-4444-4444-8444-444444444444`,
			storageKey: `${current.claim.storageKey}.${index}`
		}));
		current.repository.claim
			.mockReset()
			.mockResolvedValueOnce(claims.slice(0, 4))
			.mockResolvedValueOnce(claims.slice(4));
		let activeDeletes = 0;
		let maximumActiveDeletes = 0;
		let releaseFirstWave!: () => void;
		const firstWave = new Promise<void>((resolve) => {
			releaseFirstWave = resolve;
		});
		current.storage.delete.mockImplementation(async () => {
			activeDeletes += 1;
			maximumActiveDeletes = Math.max(maximumActiveDeletes, activeDeletes);
			if (current.storage.delete.mock.calls.length <= 4) await firstWave;
			activeDeletes -= 1;
		});
		const service = new ImageCleanupCoordinator({
			batchSize: 6,
			leaseId: () => leases.shift()!,
			logger: current.logger,
			now: () => now,
			repository: current.repository,
			storage: current.storage
		});

		const cycle = service.runOnce();
		await vi.waitFor(() => expect(current.storage.delete).toHaveBeenCalledTimes(4));
		expect(current.repository.claim).toHaveBeenCalledOnce();
		releaseFirstWave();
		await expect(cycle).resolves.toMatchObject({ claimed: 6, completed: 6 });

		expect(current.repository.claim).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ leaseId, limit: 4 })
		);
		expect(current.repository.claim).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ leaseId: secondLeaseId, limit: 2 })
		);
		expect(maximumActiveDeletes).toBe(4);
		for (const claim of claims.slice(0, 4)) {
			expect(current.repository.complete).toHaveBeenCalledWith(claim, leaseId);
		}
		for (const claim of claims.slice(4)) {
			expect(current.repository.complete).toHaveBeenCalledWith(claim, secondLeaseId);
		}
		expect(current.repository.claimMaintenanceCursor).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ leaseId: orphanLeaseId, stream: 'orphan' })
		);
		expect(current.repository.claimMaintenanceCursor).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ leaseId: accountLeaseId, stream: 'storage_account' })
		);
	});

	it('removes only unreferenced canonical objects older than 24 hours', async () => {
		const current = fixture();
		current.repository.claim.mockResolvedValueOnce([]);
		const referencedId = '55555555-5555-4555-8555-555555555555';
		const orphanId = '66666666-6666-4666-8666-666666666666';
		const freshId = '77777777-7777-4777-8777-777777777777';
		const referencedKey = `users/${userId}/${jobId}/${referencedId}.png`;
		const orphanKey = `users/${userId}/${jobId}/${orphanId}.png`;
		const freshKey = `users/${userId}/${jobId}/${freshId}.png`;
		current.storage.listObjects.mockResolvedValueOnce({
			emptyDirectories: [],
			nextAfter: null,
			objects: [
				{ key: referencedKey, mtimeMs: now.getTime() - ORPHAN_MINIMUM_AGE_MS, sizeBytes: 1 },
				{ key: orphanKey, mtimeMs: now.getTime() - ORPHAN_MINIMUM_AGE_MS - 1, sizeBytes: 1 },
				{ key: freshKey, mtimeMs: now.getTime() - 1_000, sizeBytes: 1 }
			],
			temporaryObjects: []
		} satisfies StorageObjectPage);
		current.repository.referencedKeys.mockResolvedValueOnce(new Set([referencedKey]));

		await expect(current.service.runOnce()).resolves.toMatchObject({
			orphansDeleted: 1,
			orphansExamined: 3
		});

		expect(current.repository.referencedKeys).toHaveBeenCalledWith([referencedKey, orphanKey]);
		expect(current.storage.delete).toHaveBeenCalledTimes(1);
		expect(current.storage.delete).toHaveBeenCalledWith(orphanKey);
	});

	it('resumes both maintenance streams from claimed PostgreSQL cursors and advances them', async () => {
		const current = fixture();
		current.repository.claim.mockResolvedValueOnce([]);
		const orphanCursor = `${key}.cursor`;
		const orphanNext = `${key}.next`;
		const accountNext = '88888888-8888-4888-8888-888888888888';
		current.repository.claimMaintenanceCursor.mockImplementation(async (input) => ({
			cursor: input.stream === 'orphan' ? orphanCursor : userId,
			leaseId: input.leaseId,
			stream: input.stream
		}));
		current.storage.listObjects.mockResolvedValueOnce({
			emptyDirectories: [],
			nextAfter: orphanNext,
			objects: [],
			temporaryObjects: []
		});
		current.repository.reconcileStorageAccountsPage.mockResolvedValueOnce({
			discrepancies: [],
			examined: 1,
			failures: 0,
			nextAfter: accountNext
		});

		await current.service.runOnce();

		expect(current.storage.listObjects).toHaveBeenCalledWith({ after: orphanCursor, limit: 100 });
		expect(current.repository.reconcileStorageAccountsPage).toHaveBeenCalledWith({
			after: userId,
			limit: 100
		});
		expect(current.repository.advanceMaintenanceCursor).toHaveBeenCalledWith(
			expect.objectContaining({ stream: 'orphan' }),
			orphanNext
		);
		expect(current.repository.advanceMaintenanceCursor).toHaveBeenCalledWith(
			expect.objectContaining({ stream: 'storage_account' }),
			accountNext
		);
	});

	it('advances an orphan page when one file delete fails so the tail cannot starve', async () => {
		const current = fixture();
		current.repository.claim.mockResolvedValueOnce([]);
		const orphanNext = `${key}.next`;
		current.storage.listObjects.mockResolvedValueOnce({
			emptyDirectories: [],
			nextAfter: orphanNext,
			objects: [
				{ key, mtimeMs: now.getTime() - ORPHAN_MINIMUM_AGE_MS - 1, sizeBytes: 1 }
			],
			temporaryObjects: []
		});
		current.storage.delete.mockRejectedValueOnce(new Error('single orphan delete failed'));

		await expect(current.service.runOnce()).resolves.toMatchObject({ orphansDeleted: 0 });

		expect(current.repository.advanceMaintenanceCursor).toHaveBeenCalledWith(
			expect.objectContaining({ stream: 'orphan' }),
			orphanNext
		);
	});

	it('abandons without advancing when an orphan page cannot be listed', async () => {
		const current = fixture();
		current.repository.claim.mockResolvedValueOnce([]);
		current.storage.listObjects.mockRejectedValueOnce(new Error('storage listing unavailable'));

		await expect(current.service.runOnce()).rejects.toThrow('storage listing unavailable');

		expect(current.repository.abandonMaintenanceCursor).toHaveBeenCalledWith(
			expect.objectContaining({ stream: 'orphan' })
		);
		expect(current.repository.advanceMaintenanceCursor).not.toHaveBeenCalled();
	});

	it('removes abandoned no-clobber temporary links only after 24 hours', async () => {
		const current = fixture();
		current.repository.claim.mockResolvedValueOnce([]);
		const temporaryPath = `users/${userId}/${jobId}/.${imageId}.png.${leaseId}.tmp`;
		current.storage.listObjects.mockResolvedValueOnce({
			emptyDirectories: [],
			nextAfter: null,
			objects: [],
			temporaryObjects: [
				{
					mtimeMs: now.getTime() - ORPHAN_MINIMUM_AGE_MS - 1,
					relativePath: temporaryPath,
					sizeBytes: 1
				}
			]
		} satisfies StorageObjectPage);

		await expect(current.service.runOnce()).resolves.toMatchObject({
			orphansExamined: 1,
			temporaryDeleted: 1
		});
		expect(current.storage.deleteTemporary).toHaveBeenCalledWith(temporaryPath);
	});

	it('removes old empty directories and exposes a retryable failure without touching fresh ones', async () => {
		const current = fixture();
		current.repository.claim.mockResolvedValueOnce([]);
		const oldRemoved = `users/${userId}/${jobId}`;
		const oldRaced = `users/${userId}/55555555-5555-4555-8555-555555555555`;
		const oldFailed = `users/${userId}/66666666-6666-4666-8666-666666666666`;
		const fresh = `users/${userId}/77777777-7777-4777-8777-777777777777`;
		current.storage.listObjects.mockResolvedValueOnce({
			emptyDirectories: [
				{ mtimeMs: now.getTime() - ORPHAN_MINIMUM_AGE_MS, relativePath: oldRemoved },
				{ mtimeMs: now.getTime() - ORPHAN_MINIMUM_AGE_MS - 1, relativePath: oldRaced },
				{ mtimeMs: now.getTime() - ORPHAN_MINIMUM_AGE_MS - 1, relativePath: oldFailed },
				{ mtimeMs: now.getTime() - 1, relativePath: fresh }
			],
			nextAfter: null,
			objects: [],
			temporaryObjects: []
		});
		current.storage.deleteEmptyDirectory
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(false)
			.mockRejectedValueOnce(new Error('directory path canary'));

		await expect(current.service.runOnce()).resolves.toMatchObject({
			emptyDirectoriesDeleted: 1,
			orphansExamined: 4
		});
		expect(current.storage.deleteEmptyDirectory.mock.calls).toEqual([
			[oldRemoved],
			[oldRaced],
			[oldFailed]
		]);
		expect(current.warn).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'cleanup.empty_directory_delete_failed' }),
			'Empty image directory cleanup was deferred'
		);
		expect(JSON.stringify(current.warn.mock.calls)).not.toContain('directory path canary');
	});

	it('reports storage accounts that were transactionally reconciled', async () => {
		const current = fixture();
		current.repository.claim.mockResolvedValueOnce([]);
		current.repository.reconcileStorageAccountsPage.mockResolvedValueOnce({
			discrepancies: [{
				accountMissing: false,
				actualReservedBytes: 1,
				actualResultBytes: 2,
				actualTemporaryBytes: 3,
				recordedReservedBytes: 4,
				recordedResultBytes: 5,
				recordedTemporaryBytes: 6,
				expectedOverQuota: false,
				recordedOverQuota: true,
				userId
			}] satisfies StorageAccountDiscrepancy[],
			examined: 1,
			failures: 0,
			nextAfter: null
		});

		await expect(current.service.runOnce()).resolves.toMatchObject({
			accountDiscrepancies: 1,
			storageAccountsExamined: 1
		});

		expect(current.warn).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'cleanup.storage_account_reconciled', user_id: userId }),
			expect.any(String)
		);
	});

	it('advances a storage-account page after isolated user failures and reports them', async () => {
		const current = fixture();
		current.repository.claim.mockResolvedValueOnce([]);
		const next = '88888888-8888-4888-8888-888888888888';
		current.repository.reconcileStorageAccountsPage.mockResolvedValueOnce({
			discrepancies: [],
			examined: 2,
			failures: 1,
			nextAfter: next
		});

		await expect(current.service.runOnce()).resolves.toMatchObject({
			accountReconcileFailures: 1,
			storageAccountsExamined: 2
		});

		expect(current.repository.advanceMaintenanceCursor).toHaveBeenCalledWith(
			expect.objectContaining({ stream: 'storage_account' }),
			next
		);
		expect(current.warn).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'cleanup.storage_account_reconcile_failed', failures: 1 }),
			expect.any(String)
		);
	});
});
