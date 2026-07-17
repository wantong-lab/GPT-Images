import * as z from 'zod';

const requiredNonEmptyString = z.string().trim().min(1);

const workerConfigSchema = z.object({
	DATABASE_URL: requiredNonEmptyString,
	IMAGE_STORAGE_ROOT: requiredNonEmptyString,
	IMAGE_WORKER_HMAC_FILE: requiredNonEmptyString,
	LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
	NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
	REDIS_URL: requiredNonEmptyString
});

export type WorkerConfig = Readonly<{
	databaseUrl: string;
	imageStorageRoot: string;
	imageWorkerHmacFile: string;
	logLevel: z.infer<typeof workerConfigSchema>['LOG_LEVEL'];
	nodeEnv: z.infer<typeof workerConfigSchema>['NODE_ENV'];
	redisUrl: string;
}>;

let cachedWorkerConfig: WorkerConfig | undefined;

export function parseWorkerConfig(source: NodeJS.ProcessEnv = process.env): WorkerConfig {
	const parsed = workerConfigSchema.parse(source);
	return Object.freeze({
		databaseUrl: parsed.DATABASE_URL,
		imageStorageRoot: parsed.IMAGE_STORAGE_ROOT,
		imageWorkerHmacFile: parsed.IMAGE_WORKER_HMAC_FILE,
		logLevel: parsed.LOG_LEVEL,
		nodeEnv: parsed.NODE_ENV,
		redisUrl: parsed.REDIS_URL
	});
}

export function getWorkerConfig(source: NodeJS.ProcessEnv = process.env): WorkerConfig {
	if (!cachedWorkerConfig) cachedWorkerConfig = parseWorkerConfig(source);
	return cachedWorkerConfig;
}

export function resetWorkerConfigForTests(): void {
	cachedWorkerConfig = undefined;
}
