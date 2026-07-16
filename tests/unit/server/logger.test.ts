import { describe, expect, it } from 'vitest';
import { redactSensitiveText, redactSensitiveValue, serializeError } from '$lib/server/logger';

describe('server logging redaction', () => {
	it('redacts bearer credentials and ticket query parameters', () => {
		const input = 'Authorization: Bearer secret-token https://example.test/callback?ticket=opaque';
		const redacted = redactSensitiveText(input);

		expect(redacted).not.toContain('secret-token');
		expect(redacted).not.toContain('opaque');
	});

	it('redacts PostgreSQL and Redis credentials in fields and free text', () => {
		const input = {
			databaseUrl: 'postgresql://app:db-password@postgres:5432/image',
			nested: {
				connectionString: 'redis://default:redis-password@redis:6379/0',
				message: 'connect postgresql://app:db-password@postgres:5432/image?password=query-secret'
			}
		};

		const redacted = JSON.stringify(redactSensitiveValue(input));
		expect(redacted).not.toContain('db-password');
		expect(redacted).not.toContain('redis-password');
		expect(redacted).not.toContain('query-secret');
		expect(redacted).toContain('[REDACTED]');
	});

	it('sanitizes error messages and stacks', () => {
		const serialized = serializeError(new Error('failed with sk-abcdefgh12345678'));

		expect(serialized.message).toBe('failed with [REDACTED]');
		expect(serialized.stack).not.toContain('sk-abcdefgh12345678');
	});

	it('redacts sensitive fields at arbitrary nesting depths without mutating input', () => {
		const input = {
			context: {
				payload: {
					apiKey: 'sk-nested-secret',
					label: 'safe'
				}
			}
		};

		expect(redactSensitiveValue(input)).toEqual({
			context: { payload: { apiKey: '[REDACTED]', label: 'safe' } }
		});
		expect(input.context.payload.apiKey).toBe('sk-nested-secret');
	});

	it('handles circular structures without throwing', () => {
		const input: Record<string, unknown> = {};
		input.self = input;

		expect(redactSensitiveValue(input)).toEqual({ self: '[Circular]' });
	});
});
