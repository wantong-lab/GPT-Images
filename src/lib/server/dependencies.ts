import { checkDatabase, getDbPool } from './db';
import { getConfig, type AppConfig } from './config';
import { checkRedis, getRedisConnection } from './queue';
import { checkStorage } from './storage';

export type DependencyStatus = 'ok' | 'unavailable' | 'unconfigured';

export interface DependencyChecks {
	postgres: DependencyStatus;
	redis: DependencyStatus;
	storage: Exclude<DependencyStatus, 'unconfigured'>;
}

export interface DependencyProbes {
	postgres: () => Promise<boolean>;
	redis: () => Promise<boolean>;
	storage: () => Promise<boolean>;
}

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const inFlightProbes = new WeakMap<() => Promise<boolean>, Promise<boolean>>();
const defaultProbeSets = new WeakMap<AppConfig, DependencyProbes>();

function runSingleFlight(probe: () => Promise<boolean>): Promise<boolean> {
	const existing = inFlightProbes.get(probe);
	if (existing) return existing;

	const pending = Promise.resolve()
		.then(probe)
		.catch(() => false)
		.finally(() => {
			if (inFlightProbes.get(probe) === pending) inFlightProbes.delete(probe);
		});
	inFlightProbes.set(probe, pending);
	return pending;
}

async function withinTimeout(probe: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			runSingleFlight(probe),
			new Promise<boolean>((resolve) => {
				timeout = setTimeout(() => resolve(false), timeoutMs);
			})
		]);
	} catch {
		return false;
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

function defaultProbes(config: AppConfig): DependencyProbes {
	const existing = defaultProbeSets.get(config);
	if (existing) return existing;

	const probes = {
		postgres: async () => (await checkDatabase(getDbPool(config))).ok,
		redis: async () => (await checkRedis(getRedisConnection(config))).ok,
		storage: async () => (await checkStorage(config.imageStorageRoot)).ok
	};
	defaultProbeSets.set(config, probes);
	return probes;
}

export async function checkDependencies(
	config: AppConfig = getConfig(),
	probes: DependencyProbes = defaultProbes(config),
	timeoutMs = DEFAULT_PROBE_TIMEOUT_MS
): Promise<DependencyChecks> {
	const [postgresOk, redisOk, storageOk] = await Promise.all([
		config.databaseUrl ? withinTimeout(probes.postgres, timeoutMs) : Promise.resolve(undefined),
		config.redisUrl ? withinTimeout(probes.redis, timeoutMs) : Promise.resolve(undefined),
		config.nodeEnv === 'production' && !config.imageStorageRootConfigured
			? Promise.resolve(false)
			: withinTimeout(probes.storage, timeoutMs)
	]);

	return {
		postgres: postgresOk === undefined ? 'unconfigured' : postgresOk ? 'ok' : 'unavailable',
		redis: redisOk === undefined ? 'unconfigured' : redisOk ? 'ok' : 'unavailable',
		storage: storageOk ? 'ok' : 'unavailable'
	};
}

export function dependenciesReady(checks: DependencyChecks): boolean {
	return Object.values(checks).every((status) => status === 'ok');
}
