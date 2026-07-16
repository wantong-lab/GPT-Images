import * as z from 'zod';

const optionalNonEmptyString = z.preprocess(
	(value) => (value === '' ? undefined : value),
	z.string().trim().min(1).optional()
);

const configSchema = z.object({
	APP_ORIGIN: z.preprocess(
		(value) => (value === '' ? undefined : value),
		z.url().optional()
	),
	DATABASE_URL: optionalNonEmptyString,
	IMAGE_SSO_HMAC_FILE: optionalNonEmptyString,
	IMAGE_STORAGE_ROOT: optionalNonEmptyString,
	IMAGE_WORKER_HMAC_FILE: optionalNonEmptyString,
	LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
	NEW_API_BOOTSTRAP_INTERNAL_URL: z.preprocess(
		(value) => (value === '' ? undefined : value),
		z.url().optional()
	),
	NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
	REDIS_URL: optionalNonEmptyString
});

export type AppConfig = Readonly<{
	appOrigin?: string;
	databaseUrl?: string;
	imageSsoHmacFile?: string;
	imageStorageRoot: string;
	imageStorageRootConfigured: boolean;
	imageWorkerHmacFile?: string;
	logLevel: z.infer<typeof configSchema>['LOG_LEVEL'];
	newApiBootstrapInternalUrl?: string;
	nodeEnv: z.infer<typeof configSchema>['NODE_ENV'];
	redisUrl?: string;
}>;

let cachedConfig: AppConfig | undefined;

export function parseConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
	const parsed = configSchema.parse(source);

	return Object.freeze({
		appOrigin: parsed.APP_ORIGIN,
		databaseUrl: parsed.DATABASE_URL,
		imageSsoHmacFile: parsed.IMAGE_SSO_HMAC_FILE,
		imageStorageRoot: parsed.IMAGE_STORAGE_ROOT ?? './data/images',
		imageStorageRootConfigured: parsed.IMAGE_STORAGE_ROOT !== undefined,
		imageWorkerHmacFile: parsed.IMAGE_WORKER_HMAC_FILE,
		logLevel: parsed.LOG_LEVEL,
		newApiBootstrapInternalUrl: parsed.NEW_API_BOOTSTRAP_INTERNAL_URL,
		nodeEnv: parsed.NODE_ENV,
		redisUrl: parsed.REDIS_URL
	});
}

export function getConfig(): AppConfig {
	if (!cachedConfig) cachedConfig = parseConfig();
	return cachedConfig;
}

export function resetConfigForTests(): void {
	cachedConfig = undefined;
}
