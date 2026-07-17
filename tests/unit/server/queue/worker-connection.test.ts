import { afterEach, describe, expect, it, vi } from 'vitest';

import { logger } from '$lib/server/logger';
import {
	closeWorkerRedisConnection,
	createWorkerRedisConnection
} from '$lib/server/queue/worker-connection';

describe('BullMQ Worker Redis connection', () => {
	const connections: ReturnType<typeof createWorkerRedisConnection>[] = [];

	afterEach(async () => {
		await Promise.all(connections.splice(0).map((connection) => closeWorkerRedisConnection(connection)));
		vi.restoreAllMocks();
	});

	it('uses persistent consumer retry semantics without a client-side key prefix', () => {
		const connection = createWorkerRedisConnection('redis://localhost:6379/15');
		connections.push(connection);

		expect(connection.options.lazyConnect).toBe(true);
		expect(connection.options.maxRetriesPerRequest).toBeNull();
		expect(connection.options.enableOfflineQueue).toBe(true);
		expect(connection.options.connectTimeout).toBe(5_000);
		expect(connection.options.commandTimeout).toBeUndefined();
		expect(connection.options.keyPrefix).not.toBeTruthy();
		expect(connection.status).toBe('wait');
	});

	it('requires a URL and rejects a caller-supplied key prefix', () => {
		expect(() => createWorkerRedisConnection('')).toThrow('REDIS_URL is required');
		expect(() =>
			createWorkerRedisConnection('redis://localhost:6379', { keyPrefix: 'unsafe:' })
		).toThrow('keyPrefix is not supported');
	});

	it('sanitizes connection errors instead of logging Redis credentials', () => {
		const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
		const connection = createWorkerRedisConnection('redis://localhost:6379');
		connections.push(connection);

		connection.emit(
			'error',
			Object.assign(new Error('failed redis://default:worker-password@redis:6379'), {
				command: { args: ['default', 'worker-password'], name: 'auth' }
			})
		);

		const logged = JSON.stringify(warn.mock.calls);
		expect(logged).not.toContain('worker-password');
		expect(logged).not.toContain('command');
		expect(logged).toContain('[REDACTED]');
	});
});
