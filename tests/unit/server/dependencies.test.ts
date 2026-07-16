import { describe, expect, it, vi } from 'vitest';
import { checkDependencies, dependenciesReady, type DependencyProbes } from '$lib/server/dependencies';
import { parseConfig } from '$lib/server/config';

function probes(result: boolean): DependencyProbes {
	return {
		postgres: vi.fn().mockResolvedValue(result),
		redis: vi.fn().mockResolvedValue(result),
		storage: vi.fn().mockResolvedValue(result)
	};
}

describe('dependency readiness', () => {
	it('reports unconfigured network dependencies without invoking their probes', async () => {
		const configuredProbes = probes(true);
		const checks = await checkDependencies(parseConfig({ NODE_ENV: 'test' }), configuredProbes);

		expect(checks).toEqual({ postgres: 'unconfigured', redis: 'unconfigured', storage: 'ok' });
		expect(configuredProbes.postgres).not.toHaveBeenCalled();
		expect(configuredProbes.redis).not.toHaveBeenCalled();
		expect(configuredProbes.storage).toHaveBeenCalledOnce();
		expect(dependenciesReady(checks)).toBe(false);
	});

	it('reports ready only when all configured dependencies pass', async () => {
		const checks = await checkDependencies(
			parseConfig({ DATABASE_URL: 'postgres://db/image', REDIS_URL: 'redis://redis:6379', NODE_ENV: 'test' }),
			probes(true)
		);

		expect(checks).toEqual({ postgres: 'ok', redis: 'ok', storage: 'ok' });
		expect(dependenciesReady(checks)).toBe(true);
	});

	it('fails production readiness when IMAGE_STORAGE_ROOT was not explicitly configured', async () => {
		const configuredProbes = probes(true);
		const checks = await checkDependencies(
			parseConfig({
				DATABASE_URL: 'postgres://db/image',
				REDIS_URL: 'redis://redis:6379',
				NODE_ENV: 'production'
			}),
			configuredProbes
		);

		expect(checks.storage).toBe('unavailable');
		expect(configuredProbes.storage).not.toHaveBeenCalled();
		expect(dependenciesReady(checks)).toBe(false);
	});

	it('collapses errors and timeouts to non-sensitive unavailable states', async () => {
		const failingProbes: DependencyProbes = {
			postgres: vi.fn().mockRejectedValue(new Error('postgres://user:password@secret-host/db')),
			redis: vi.fn(() => new Promise<boolean>(() => undefined)),
			storage: vi.fn().mockResolvedValue(false)
		};
		const checks = await checkDependencies(
			parseConfig({ DATABASE_URL: 'postgres://db/image', REDIS_URL: 'redis://redis:6379', NODE_ENV: 'test' }),
			failingProbes,
			5
		);

		expect(checks).toEqual({ postgres: 'unavailable', redis: 'unavailable', storage: 'unavailable' });
		expect(JSON.stringify(checks)).not.toContain('password');
	});

	it('shares an in-flight probe across concurrent readiness requests', async () => {
		const pending = new Promise<boolean>(() => undefined);
		const sharedProbes: DependencyProbes = {
			postgres: vi.fn(() => pending),
			redis: vi.fn(() => pending),
			storage: vi.fn(() => pending)
		};
		const config = parseConfig({
			DATABASE_URL: 'postgres://db/image',
			REDIS_URL: 'redis://redis:6379',
			NODE_ENV: 'test'
		});

		const [first, second] = await Promise.all([
			checkDependencies(config, sharedProbes, 5),
			checkDependencies(config, sharedProbes, 5)
		]);

		expect(first).toEqual(second);
		expect(sharedProbes.postgres).toHaveBeenCalledOnce();
		expect(sharedProbes.redis).toHaveBeenCalledOnce();
		expect(sharedProbes.storage).toHaveBeenCalledOnce();
	});
});
