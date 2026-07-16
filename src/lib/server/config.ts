import * as z from 'zod';

import { validateApplicationOrigin, validateInternalBaseUrl } from './security/urls';

const optionalNonEmptyString = z.preprocess(
	(value) => (value === '' ? undefined : value),
	z.string().trim().min(1).optional()
);

const configSchema = z.object({
	APP_ORIGIN: optionalNonEmptyString,
	DATABASE_URL: optionalNonEmptyString,
	IMAGE_SSO_HMAC_FILE: optionalNonEmptyString,
	IMAGE_STORAGE_ROOT: optionalNonEmptyString,
	IMAGE_WORKER_HMAC_FILE: optionalNonEmptyString,
	LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
	NEW_API_BOOTSTRAP_INTERNAL_URL: optionalNonEmptyString,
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
	const appOrigin = parsed.APP_ORIGIN
		? validateApplicationOrigin(parsed.APP_ORIGIN, parsed.NODE_ENV === 'production')
		: undefined;
	const newApiBootstrapInternalUrl = parsed.NEW_API_BOOTSTRAP_INTERNAL_URL
		? validateInternalBaseUrl(parsed.NEW_API_BOOTSTRAP_INTERNAL_URL)
		: undefined;

	return Object.freeze({
		appOrigin,
		databaseUrl: parsed.DATABASE_URL,
		imageSsoHmacFile: parsed.IMAGE_SSO_HMAC_FILE,
		imageStorageRoot: parsed.IMAGE_STORAGE_ROOT ?? './data/images',
		imageStorageRootConfigured: parsed.IMAGE_STORAGE_ROOT !== undefined,
		imageWorkerHmacFile: parsed.IMAGE_WORKER_HMAC_FILE,
		logLevel: parsed.LOG_LEVEL,
		newApiBootstrapInternalUrl,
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
