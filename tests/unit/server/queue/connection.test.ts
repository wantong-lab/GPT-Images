import { afterEach, describe, expect, it, vi } from 'vitest';

import { closeRedisConnection, createRedisConnection, getRedisConnection } from '$lib/server/queue/connection';
import { logger } from '$lib/server/logger';

describe('Redis producer connection', () => {
	const connections: ReturnType<typeof createRedisConnection>[] = [];

	afterEach(async () => {
		await Promise.all(connections.splice(0).map((connection) => closeRedisConnection(connection)));
		vi.restoreAllMocks();
	});

	it('requires REDIS_URL when no configured source exists', () => {
		expect(() => createRedisConnection({} as never)).toThrow('REDIS_URL is required');
	});

	it('uses lazy fail-fast settings and never configures keyPrefix', () => {
		const connection = createRedisConnection('redis://localhost:6379/15');
		connections.push(connection);

		expect(connection.options.lazyConnect).toBe(true);
		expect(connection.options.maxRetriesPerRequest).toBe(1);
		expect(connection.options.enableOfflineQueue).toBe(false);
		expect(connection.options.connectTimeout).toBe(5_000);
		expect(connection.options.commandTimeout).toBe(5_000);
		expect(connection.options.keyPrefix).not.toBeTruthy();
		expect(connection.status).toBe('wait');
	});

	it('rejects caller-provided key prefixes instead of creating a second namespace', () => {
		expect(() => createRedisConnection('redis://localhost:6379', { keyPrefix: 'unsafe:' })).toThrow(
			'keyPrefix is not supported'
		);
	});

	it('sanitizes connection errors instead of emitting raw AUTH arguments', () => {
		const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
		const connection = createRedisConnection('redis://localhost:6379');
		connections.push(connection);
		const error = Object.assign(new Error('failed redis://default:sentinel-password@redis:6379'), {
			command: { name: 'auth', args: ['default', 'sentinel-password'] }
		});

		connection.emit('error', error);

		const serialized = JSON.stringify(warn.mock.calls);
		expect(serialized).not.toContain('sentinel-password');
		expect(serialized).not.toContain('command');
		expect(serialized).toContain('[REDACTED]');
	});

	it('binds the default connection to one explicit Redis URL', () => {
		const connection = getRedisConnection('redis://localhost:6379/15');
		connections.push(connection);

		expect(getRedisConnection('redis://localhost:6379/15')).toBe(connection);
		expect(() => getRedisConnection('redis://localhost:6379/14')).toThrow('already bound');
	});
});
