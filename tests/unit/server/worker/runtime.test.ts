import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
	createVersionedImageProcessor,
	ImageWorkerRuntime,
	IntegrationWorkerProbeScheduler,
	installWorkerSignalHandlers,
	preflightWorkerResources,
	recoverExpiredExecutionJobs,
	type ImageWorkerRuntimeComponents
} from '$lib/server/worker/runtime';
import {
	IMAGE_GENERATION_JOB_NAME,
	IMAGE_GENERATION_PAYLOAD_VERSION
} from '$lib/server/queue/constants';

function runtimeFixture() {
	const calls: string[] = [];
	let finishWorker!: () => void;
	const workerDone = new Promise<void>((resolve) => {
		finishWorker = resolve;
	});
	const logger = { info: vi.fn(), warn: vi.fn() };
	const components: ImageWorkerRuntimeComponents = {
		billing: {
			start: vi.fn(() => calls.push('billing.start')),
			stop: vi.fn(async () => {
				calls.push('billing.stop');
			})
		},
		cleanup: {
			runOnce: vi.fn(async () => {
				calls.push('cleanup.recover');
				return {} as never;
			}),
			start: vi.fn(() => calls.push('cleanup.start')),
			stop: vi.fn(async () => {
				calls.push('cleanup.stop');
			})
		},
		closeDatabase: vi.fn(async () => {
			calls.push('database.close');
		}),
		closeQueue: vi.fn(async () => {
			calls.push('queue.close');
		}),
		closeQueueConnection: vi.fn(async () => {
			calls.push('queue-redis.close');
		}),
		closeWorkerConnection: vi.fn(async () => {
			calls.push('worker-redis.close');
		}),
		coordinator: {
			runOnce: vi.fn(async () => {
				calls.push('coordinator.recover');
				return { acquired: true };
			}),
			start: vi.fn(() => calls.push('coordinator.start')),
			stop: vi.fn(async () => {
				calls.push('coordinator.stop');
			})
		},
		execution: {
			abortAll: vi.fn(() => calls.push('execution.abort'))
		},
		integrationProbe: {
			runOnce: vi.fn(async () => {
				calls.push('integration-probe.run');
				return false;
			}),
			start: vi.fn(() => calls.push('integration-probe.start')),
			stop: vi.fn(async () => {
				calls.push('integration-probe.stop');
			})
		},
		logger,
		preflight: vi.fn(async () => {
			calls.push('resources.preflight');
		}),
		worker: {
			done: workerDone,
			start: vi.fn(async () => {
				calls.push('worker.start');
			}),
			stop: vi.fn(async () => {
				calls.push('worker.stop');
				finishWorker();
			})
		}
	};
	return { calls, components, logger, runtime: new ImageWorkerRuntime(components) };
}

describe('ImageWorkerRuntime', () => {
	it('finishes startup recovery before beginning BullMQ consumption and periodic coordination', async () => {
		const current = runtimeFixture();

		await current.runtime.start();

		expect(current.calls).toEqual([
			'resources.preflight',
			'integration-probe.run',
			'coordinator.recover',
			'worker.start',
			'coordinator.start',
			'billing.start',
			'cleanup.start',
			'integration-probe.start'
		]);
		await current.runtime.stop();
	});

	it('fails before recovery or consumption when local storage or the Worker secret is unavailable', async () => {
		const current = runtimeFixture();
		current.components.preflight = vi.fn(async () => {
			throw new Error('missing mount');
		});
		current.runtime = new ImageWorkerRuntime(current.components);

		await expect(current.runtime.start()).rejects.toThrow('failed to start');

		expect(current.components.coordinator.runOnce).not.toHaveBeenCalled();
		expect(current.components.cleanup.runOnce).not.toHaveBeenCalled();
		expect(current.components.worker.start).not.toHaveBeenCalled();
		expect(current.components.integrationProbe.runOnce).not.toHaveBeenCalled();
	});

	it('records a failed startup probe without blocking existing generation work', async () => {
		const current = runtimeFixture();
		current.components.integrationProbe.runOnce = vi.fn(async () => {
			throw new Error('https://worker-secret@new-api.internal');
		});
		current.runtime = new ImageWorkerRuntime(current.components);

		await expect(current.runtime.start()).resolves.toBeUndefined();

		expect(current.components.worker.start).toHaveBeenCalledOnce();
		expect(current.components.integrationProbe.start).toHaveBeenCalledOnce();
		expect(current.logger.warn).toHaveBeenCalledWith(
			{
				component: 'image-worker',
				event: 'worker.integration_probe_failed'
			},
			expect.any(String)
		);
		expect(JSON.stringify(current.logger.warn.mock.calls)).not.toContain('worker-secret');
		await current.runtime.stop();
	});

	it('preflights a private storage directory and reads the Worker secret without retaining it', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'image-worker-runtime-'));
		const storageRoot = path.join(directory, 'images');
		const secretFile = path.join(directory, 'worker-secret');
		try {
			await mkdir(storageRoot, { mode: 0o700 });
			await writeFile(secretFile, Buffer.alloc(32, 7), { mode: 0o600 });
			const redis = {
				status: 'wait',
				connect: vi.fn(async () => undefined),
				ping: vi.fn(async () => 'PONG')
			};

			await expect(
				preflightWorkerResources(
					{ imageStorageRoot: storageRoot, imageWorkerHmacFile: secretFile },
					redis as never
				)
			).resolves.toBeUndefined();
			expect(redis.connect).toHaveBeenCalledOnce();
			expect(redis.ping).toHaveBeenCalledOnce();

			await chmod(storageRoot, 0o755);
			await expect(
				preflightWorkerResources(
					{ imageStorageRoot: storageRoot, imageWorkerHmacFile: secretFile },
					redis as never
				)
			).rejects.toThrow('failed to start');
		} finally {
			await rm(directory, { force: true, recursive: true });
		}
	});

	it('fails closed when Worker Redis cannot be reached during preflight', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'image-worker-redis-preflight-'));
		const storageRoot = path.join(directory, 'images');
		const secretFile = path.join(directory, 'worker-secret');
		try {
			await mkdir(storageRoot, { mode: 0o700 });
			await writeFile(secretFile, Buffer.alloc(32, 7), { mode: 0o600 });
			const redis = {
				status: 'ready',
				connect: vi.fn(async () => undefined),
				ping: vi.fn(async () => {
					throw new Error('getaddrinfo ENOTFOUND image-redis');
				})
			};

			await expect(
				preflightWorkerResources(
					{ imageStorageRoot: storageRoot, imageWorkerHmacFile: secretFile },
					redis as never
				)
			).rejects.toThrow('failed to start');
			expect(redis.ping).toHaveBeenCalledOnce();
		} finally {
			await rm(directory, { force: true, recursive: true });
		}
	});

	it('bounds a Redis preflight that never settles', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'image-worker-redis-timeout-'));
		const storageRoot = path.join(directory, 'images');
		const secretFile = path.join(directory, 'worker-secret');
		try {
			await mkdir(storageRoot, { mode: 0o700 });
			await writeFile(secretFile, Buffer.alloc(32, 7), { mode: 0o600 });
			const redis = {
				status: 'ready',
				connect: vi.fn(async () => undefined),
				ping: vi.fn(() => new Promise<string>(() => undefined))
			};

			await expect(
				preflightWorkerResources(
					{ imageStorageRoot: storageRoot, imageWorkerHmacFile: secretFile },
					redis as never,
					10
				)
			).rejects.toThrow('failed to start');
		} finally {
			await rm(directory, { force: true, recursive: true });
		}
	});

	it('waits for the cross-replica coordinator lock before starting consumption', async () => {
		const current = runtimeFixture();
		current.components.coordinator.runOnce = vi
			.fn()
			.mockResolvedValueOnce({ acquired: false })
			.mockResolvedValueOnce({ acquired: true });
		current.components.sleep = vi.fn(async () => undefined);
		current.runtime = new ImageWorkerRuntime(current.components);

		await current.runtime.start();

		expect(current.components.coordinator.runOnce).toHaveBeenCalledTimes(2);
		expect(current.components.sleep).toHaveBeenCalledWith(250);
		expect(current.components.worker.start).toHaveBeenCalledOnce();
		await current.runtime.stop();
	});

	it('validates the payload version and never propagates untrusted payload content', async () => {
		const execution = {
			execute: vi.fn(async () => ({ kind: 'ignored' as const, status: 'missing' }))
		};
		const logger = { warn: vi.fn() };
		const processor = createVersionedImageProcessor(execution, logger);
		const jobId = '11111111-1111-4111-8111-111111111111';

		await expect(
			processor({
				data: { jobId, version: IMAGE_GENERATION_PAYLOAD_VERSION },
				name: IMAGE_GENERATION_JOB_NAME
			} as never)
		).resolves.toBeUndefined();
		expect(execution.execute).toHaveBeenCalledWith(jobId);

		await expect(
			processor({
				data: { apiKey: 'sk-worker-secret-1234567890', jobId, version: 2 },
				name: IMAGE_GENERATION_JOB_NAME
			} as never)
		).rejects.toThrow('Image Worker payload is invalid');
		const logged = JSON.stringify(logger.warn.mock.calls);
		expect(logged).not.toContain('worker-secret');
		expect(logged).not.toContain('apiKey');
	});

	it('advances expired recovery by keyset even when a full page fails', async () => {
		const firstCursor = {
			id: '11111111-1111-4111-8111-111111111111',
			leaseExpiresAt: '2026-07-17 00:00:00.000001+00'
		};
		const repository = {
			recoverExpired: vi
				.fn()
				.mockResolvedValueOnce({
					examined: 1_000,
					failed: 1_000,
					nextCursor: firstCursor,
					recovered: 0,
					skipped: 0
				})
				.mockResolvedValueOnce({
					examined: 100,
					failed: 100,
					nextCursor: null,
					recovered: 0,
					skipped: 0
				})
		};
		const logger = { warn: vi.fn() };

		await recoverExpiredExecutionJobs(repository as never, logger);

		expect(repository.recoverExpired).toHaveBeenCalledTimes(2);
		expect(repository.recoverExpired).toHaveBeenNthCalledWith(1, {
			after: undefined,
			limit: 1_000
		});
		expect(repository.recoverExpired).toHaveBeenNthCalledWith(2, {
			after: firstCursor,
			limit: 1_000
		});
		expect(logger.warn).toHaveBeenCalledWith(
			expect.objectContaining({
				examined: 1_100,
				failed_observations: 1_100,
				recovered: 0
			}),
			expect.any(String)
		);
	});

	it('aborts requests and closes schedulers, consumer, queue, Redis and PostgreSQL in order', async () => {
		const current = runtimeFixture();
		await current.runtime.start();
		current.calls.length = 0;

		await Promise.all([current.runtime.stop(), current.runtime.stop()]);

		expect(current.calls).toEqual([
			'worker.stop',
			'integration-probe.stop',
			'execution.abort',
			'coordinator.stop',
			'billing.stop',
			'cleanup.stop',
			'queue.close',
			'worker-redis.close',
			'queue-redis.close',
			'database.close'
		]);
		expect(current.components.worker.stop).toHaveBeenCalledOnce();
	});

	it('continues closing later resources after a close failure without logging the raw error', async () => {
		const current = runtimeFixture();
		current.components.closeQueue = vi.fn(async () => {
			current.calls.push('queue.close');
			throw new Error('redis://default:worker-secret@redis:6379');
		});
		current.runtime = new ImageWorkerRuntime(current.components);

		await expect(current.runtime.stop()).rejects.toThrow('did not close every resource cleanly');

		expect(current.components.closeDatabase).toHaveBeenCalledOnce();
		const logged = JSON.stringify(current.logger.warn.mock.calls);
		expect(logged).not.toContain('worker-secret');
		expect(logged).not.toContain('redis://');
	});

	it.each(['SIGTERM', 'SIGINT'] as const)('turns %s into one graceful runtime stop', async (signal) => {
		const current = runtimeFixture();
		const target = Object.assign(new EventEmitter(), { exitCode: undefined as number | undefined });
		const signals = installWorkerSignalHandlers(current.runtime, {
			logger: current.components.logger,
			target: target as never
		});

		target.emit(signal);
		await signals.done;

		expect(current.components.execution.abortAll).toHaveBeenCalledOnce();
		expect(current.components.worker.stop).toHaveBeenCalledOnce();
		expect(target.exitCode).toBeUndefined();
		signals.dispose();
	});
});

describe('IntegrationWorkerProbeScheduler', () => {
	it('runs periodically without overlapping and waits for the active probe during shutdown', async () => {
		vi.useFakeTimers();
		let finishProbe!: () => void;
		const probe = new Promise<void>((resolve) => {
			finishProbe = resolve;
		});
		const runner = {
			runOnce: vi.fn(async () => {
				await probe;
				return true;
			})
		};
		const scheduler = new IntegrationWorkerProbeScheduler({
			intervalMs: 50,
			runner
		});

		try {
			scheduler.start();
			await vi.advanceTimersByTimeAsync(50);
			expect(runner.runOnce).toHaveBeenCalledOnce();

			await vi.advanceTimersByTimeAsync(500);
			expect(runner.runOnce).toHaveBeenCalledOnce();

			let stopped = false;
			const stopping = scheduler.stop().then(() => {
				stopped = true;
			});
			await Promise.resolve();
			expect(stopped).toBe(false);

			finishProbe();
			await stopping;
			expect(stopped).toBe(true);
			await vi.advanceTimersByTimeAsync(500);
			expect(runner.runOnce).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	it('keeps polling after a failed probe without logging its raw error', async () => {
		vi.useFakeTimers();
		const logger = { warn: vi.fn() };
		const runner = {
			runOnce: vi
				.fn()
				.mockRejectedValueOnce(new Error('worker-key-material'))
				.mockResolvedValue(false)
		};
		const scheduler = new IntegrationWorkerProbeScheduler({
			intervalMs: 25,
			logger,
			runner
		});

		try {
			scheduler.start();
			await vi.advanceTimersByTimeAsync(50);

			expect(runner.runOnce).toHaveBeenCalledTimes(2);
			expect(logger.warn).toHaveBeenCalledWith(
				{
					component: 'image-worker',
					event: 'worker.integration_probe_failed'
				},
				expect.any(String)
			);
			expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('worker-key-material');
			await scheduler.stop();
		} finally {
			vi.useRealTimers();
		}
	});
});
