import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	createLogger,
	redactSensitiveText,
	redactSensitiveValue,
	serializeError
} from '$lib/server/logger';

afterEach(() => {
	vi.unstubAllEnvs();
});

describe('server logging redaction', () => {
	it('uses an explicit level without parsing image-web configuration at import time', async () => {
		expect(createLogger('silent').level).toBe('silent');
		vi.stubEnv('APP_ORIGIN', 'not-an-origin');
		vi.stubEnv('NEW_API_BOOTSTRAP_INTERNAL_URL', 'not-an-internal-url');
		vi.resetModules();

		await expect(import('$lib/server/logger')).resolves.toHaveProperty('logger');
	});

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

	it('redacts raw keys embedded between underscores', () => {
		const canary = 'sk-canary-raw-key-1234567890';
		const serialized = JSON.stringify(
			redactSensitiveValue({ label: `prefix_${canary}_suffix`, message: `failed:${canary}_suffix` })
		);

		expect(serialized).not.toContain(canary);
		expect(serialized).toContain('[REDACTED]');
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

	it('redacts SSO state, nonce and HMAC signatures', () => {
		expect(
			redactSensitiveValue({
				headers: { 'X-Image-Nonce': 'nonce-value', 'X-Image-Signature': 'signature-value' },
				state: 'browser-state'
			})
		).toEqual({
			headers: { 'X-Image-Nonce': '[REDACTED]', 'X-Image-Signature': '[REDACTED]' },
			state: '[REDACTED]'
		});
		expect(redactSensitiveText('https://app.test/callback?state=secret-state&nonce=secret-nonce')).not.toContain(
			'secret-state'
		);
	});

	it('handles circular structures without throwing', () => {
		const input: Record<string, unknown> = {};
		input.self = input;

		expect(redactSensitiveValue(input)).toEqual({ self: '[Circular]' });
	});
});
