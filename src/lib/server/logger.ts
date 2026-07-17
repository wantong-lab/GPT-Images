import pino from 'pino';
import {
	REDACTED_VALUE,
	redactSensitiveText
} from './security/sensitive-text';

const CIRCULAR = '[Circular]';
const REDACT_PATHS = [
	'apiKey',
	'api_key',
	'authorization',
	'connectionString',
	'cookie',
	'csrfToken',
	'databaseUrl',
	'headers.authorization',
	'headers.cookie',
	'hmac',
	'key',
	'nonce',
	'password',
	'redisUrl',
	'req.headers.authorization',
	'req.headers.cookie',
	'secret',
	'sessionToken',
	'signature',
	'state',
	'ticket',
	'token',
	'x-image-nonce',
	'x-image-signature'
];
const SENSITIVE_FIELD = /^(?:api[_-]?key|authorization|connection[_-]?string|cookie|csrf[_-]?token|database[_-]?url|hmac|key|nonce|password|private[_-]?key|redis[_-]?url|refresh[_-]?token|secret|session[_-]?token|signature|state|ticket|token|x-image-(?:nonce|signature))$/i;
const LOG_LEVELS = new Set<LogLevel>([
	'fatal',
	'error',
	'warn',
	'info',
	'debug',
	'trace',
	'silent'
]);

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';

export { redactSensitiveText };

function redactValue(value: unknown, seen: WeakSet<object>): unknown {
	if (typeof value === 'string') return redactSensitiveText(value);
	if (value === null || typeof value !== 'object') return value;
	if (value instanceof Error) return serializeError(value);
	if (value instanceof Date) return value.toISOString();
	if (value instanceof Uint8Array) return `[Binary ${value.byteLength} bytes]`;
	if (seen.has(value)) return CIRCULAR;

	seen.add(value);
	if (Array.isArray(value)) return value.map((item) => redactValue(item, seen));

	const redacted: Record<string, unknown> = {};
	for (const [key, nestedValue] of Object.entries(value)) {
		redacted[key] = SENSITIVE_FIELD.test(key) ? REDACTED_VALUE : redactValue(nestedValue, seen);
	}
	return redacted;
}

export function redactSensitiveValue(value: unknown): unknown {
	return redactValue(value, new WeakSet());
}

export function serializeError(error: unknown): Record<string, string> {
	if (!(error instanceof Error)) return { message: redactSensitiveText(String(error)) };

	return {
		message: redactSensitiveText(error.message),
		name: error.name,
		...(error.stack ? { stack: redactSensitiveText(error.stack) } : {})
	};
}

function environmentLogLevel(source: NodeJS.ProcessEnv = process.env): LogLevel {
	const value = source.LOG_LEVEL;
	return typeof value === 'string' && LOG_LEVELS.has(value as LogLevel) ? (value as LogLevel) : 'info';
}

export function createLogger(level: LogLevel = environmentLogLevel()) {
	return pino({
		base: undefined,
		hooks: {
			logMethod(inputArgs, method) {
				const redactedArgs = inputArgs.map((value) => redactSensitiveValue(value));
				return method.apply(this, redactedArgs as Parameters<typeof method>);
			}
		},
		level,
		redact: {
			censor: REDACTED_VALUE,
			paths: REDACT_PATHS
		},
		timestamp: pino.stdTimeFunctions.isoTime
	});
}

// This module is shared by image-web and image-worker. Reading only the common
// logging setting here keeps logger import free of either process's config.
export const logger = createLogger();
