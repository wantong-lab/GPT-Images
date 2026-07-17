import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	ImageQueueCoordinator,
	type ImageQueueCoordinatorOptions
} from '$lib/server/queue/coordinator';

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function coordinatorFixture(overrides: Partial<ImageQueueCoordinatorOptions> = {}) {
	const client = {
		query: vi.fn(async (statement: string) => ({
			rows: statement.includes('pg_try_advisory_lock')
				? [{ acquired: true }]
				: [{ unlocked: true }]
		})),
		release: vi.fn()
	};
	const calls: string[] = [];
	const options: ImageQueueCoordinatorOptions = {
		database: { connect: vi.fn().mockResolvedValue(client) } as never,
		intervalMs: 1_000,
		loadGlobalConcurrency: vi.fn(async () => {
			calls.push('load');
			return 4;
		}),
		logger: { warn: vi.fn() },
		queue: {
			setGlobalConcurrency: vi.fn(async () => {
				calls.push('global');
			})
		} as never,
		reconcileQueued: vi.fn(async () => {
			calls.push('reconcile');
		}),
		recoverExpired: vi.fn(async () => {
			calls.push('recover');
		}),
		...overrides
	};
	return { calls, client, coordinator: new ImageQueueCoordinator(options), options };
}

describe('image queue coordinator', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('holds a PostgreSQL session advisory lock and runs phases in safety order', async () => {
		const { calls, client, coordinator, options } = coordinatorFixture();

		await expect(coordinator.runOnce()).resolves.toEqual({ acquired: true });

		expect(client.query).toHaveBeenNthCalledWith(
			1,
			expect.stringContaining('pg_try_advisory_lock'),
			expect.any(Array)
		);
		expect(calls).toEqual(['load', 'global', 'recover', 'reconcile']);
		expect(options.queue.setGlobalConcurrency).toHaveBeenCalledWith(4);
		expect(client.query).toHaveBeenNthCalledWith(
			2,
			expect.stringContaining('pg_advisory_unlock'),
			expect.any(Array)
		);
		expect(client.release).toHaveBeenCalledWith(false);
	});

	it('skips all work when another replica owns the coordinator lock', async () => {
		const { client, coordinator, options } = coordinatorFixture();
		client.query.mockReset().mockResolvedValueOnce({ rows: [{ acquired: false }] });

		await expect(coordinator.runOnce()).resolves.toEqual({ acquired: false });

		expect(options.loadGlobalConcurrency).not.toHaveBeenCalled();
		expect(options.queue.setGlobalConcurrency).not.toHaveBeenCalled();
		expect(options.recoverExpired).not.toHaveBeenCalled();
		expect(options.reconcileQueued).not.toHaveBeenCalled();
		expect(client.release).toHaveBeenCalledWith(false);
	});

	it('uses completion-based recursive scheduling so slow cycles never overlap', async () => {
		const firstRecovery = deferred();
		const recoverExpired = vi
			.fn()
			.mockImplementationOnce(() => firstRecovery.promise)
			.mockResolvedValue(undefined);
		const { coordinator, options } = coordinatorFixture({ recoverExpired });

		coordinator.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(options.queue.setGlobalConcurrency).toHaveBeenCalledOnce();

		await vi.advanceTimersByTimeAsync(10_000);
		expect(options.queue.setGlobalConcurrency).toHaveBeenCalledOnce();

		firstRecovery.resolve();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(999);
		expect(options.queue.setGlobalConcurrency).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(options.queue.setGlobalConcurrency).toHaveBeenCalledTimes(2);

		await coordinator.stop();
	});

	it('logs a sanitized failure and continues on the next scheduled cycle', async () => {
		const logger = { warn: vi.fn() };
		const setGlobalConcurrency = vi
			.fn()
			.mockRejectedValueOnce(new Error('redis://default:worker-password@redis:6379'))
			.mockResolvedValue(undefined);
		const firstClient = {
			query: vi
				.fn()
				.mockResolvedValueOnce({ rows: [{ acquired: true }] })
				.mockResolvedValueOnce({ rows: [{ unlocked: true }] }),
			release: vi.fn()
		};
		const secondClient = {
			query: vi
				.fn()
				.mockResolvedValueOnce({ rows: [{ acquired: true }] })
				.mockResolvedValueOnce({ rows: [{ unlocked: true }] }),
			release: vi.fn()
		};
		const { coordinator, options } = coordinatorFixture({
			database: {
				connect: vi.fn().mockResolvedValueOnce(firstClient).mockResolvedValueOnce(secondClient)
			} as never,
			logger,
			queue: { setGlobalConcurrency } as never
		});

		coordinator.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(logger.warn).toHaveBeenCalledOnce();
		const logged = JSON.stringify(logger.warn.mock.calls);
		expect(logged).not.toContain('worker-password');
		expect(logged).toContain('[REDACTED]');

		await vi.advanceTimersByTimeAsync(1_000);
		expect(setGlobalConcurrency).toHaveBeenCalledTimes(2);
		expect(options.recoverExpired).toHaveBeenCalledOnce();
		expect(options.reconcileQueued).toHaveBeenCalledOnce();

		await coordinator.stop();
	});

	it('stops future cycles and waits for the active cycle to settle', async () => {
		const recovery = deferred();
		const { coordinator, options } = coordinatorFixture({ recoverExpired: vi.fn(() => recovery.promise) });

		coordinator.start();
		await vi.advanceTimersByTimeAsync(0);
		let stopped = false;
		const stopping = coordinator.stop().then(() => {
			stopped = true;
		});
		await Promise.resolve();
		expect(stopped).toBe(false);

		recovery.resolve();
		await stopping;
		await vi.advanceTimersByTimeAsync(10_000);
		expect(options.queue.setGlobalConcurrency).toHaveBeenCalledOnce();
	});

	it('rejects invalid dynamic concurrency before recovery and still releases the lock', async () => {
		const { client, coordinator, options } = coordinatorFixture({
			loadGlobalConcurrency: vi.fn().mockResolvedValue(0)
		});

		await expect(coordinator.runOnce()).rejects.toThrow('positive safe integer');

		expect(options.queue.setGlobalConcurrency).not.toHaveBeenCalled();
		expect(options.recoverExpired).not.toHaveBeenCalled();
		expect(options.reconcileQueued).not.toHaveBeenCalled();
		expect(client.query).toHaveBeenCalledTimes(2);
		expect(client.release).toHaveBeenCalledWith(false);
	});

	it('destroys the PostgreSQL client when the session lock cannot be released', async () => {
		const client = {
			query: vi
				.fn()
				.mockResolvedValueOnce({ rows: [{ acquired: true }] })
				.mockRejectedValueOnce(new Error('connection lost during unlock')),
			release: vi.fn()
		};
		const { coordinator } = coordinatorFixture({
			database: { connect: vi.fn().mockResolvedValue(client) } as never
		});

		await expect(coordinator.runOnce()).rejects.toThrow('connection lost during unlock');
		expect(client.release).toHaveBeenCalledWith(true);
	});

	it('preserves the primary phase failure when unlock also fails', async () => {
		const logger = { warn: vi.fn() };
		const client = {
			query: vi
				.fn()
				.mockResolvedValueOnce({ rows: [{ acquired: true }] })
				.mockRejectedValueOnce(new Error('postgres://worker:unlock-password@db/image')),
			release: vi.fn()
		};
		const { coordinator } = coordinatorFixture({
			database: { connect: vi.fn().mockResolvedValue(client) } as never,
			logger,
			queue: { setGlobalConcurrency: vi.fn().mockRejectedValue(new Error('primary failure')) } as never
		});

		await expect(coordinator.runOnce()).rejects.toThrow('primary failure');

		expect(client.release).toHaveBeenCalledWith(true);
		const logged = JSON.stringify(logger.warn.mock.calls);
		expect(logged).not.toContain('unlock-password');
		expect(logged).toContain('[REDACTED]');
	});
});
