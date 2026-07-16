import { describe, expect, it } from 'vitest';

import {
	containsSensitiveText,
	isSafeExternalText,
	redactSensitiveText,
	safeRequestId
} from '$lib/server/security/sensitive-text';

const rawKeyCanary = 'sk-canary-raw-key-1234567890';

describe('sensitive text boundary', () => {
	it.each([
		`prefix_${rawKeyCanary}_suffix`,
		`prefix${rawKeyCanary}suffix`,
		'prefix Bearer credential-value suffix',
		'prefix credential=credential-value suffix',
		'https://example.test/callback?token=credential-value'
	])('detects an embedded credential shape: %s', (value) => {
		expect(containsSensitiveText(value)).toBe(true);
		expect(isSafeExternalText(value)).toBe(false);
		expect(redactSensitiveText(value)).not.toContain('credential-value');
		expect(redactSensitiveText(value)).not.toContain(rawKeyCanary);
	});

	it.each([
		`req_${rawKeyCanary}_suffix`,
		`req${rawKeyCanary}suffix`,
		'req_Bearer_credential-value',
		'reqBearerCredentialValue',
		'req_credential:value',
		'req_authorization:opaque'
	])('replaces a credential-shaped request ID: %s', (value) => {
		const resolved = safeRequestId(value);
		expect(resolved).toMatch(/^[0-9a-f-]{36}$/);
		expect(resolved).not.toBe(value);
	});

	it('preserves a bounded opaque request ID', () => {
		expect(safeRequestId('req_valid-1')).toBe('req_valid-1');
	});
});
