import { describe, expect, it, vi } from 'vitest';

import { IntegrationStateError } from '$lib/server/integration/errors';
import { initializeIntegrationOnWebStartup } from '$lib/server/integration/startup';

const EXPIRES_AT = new Date('2026-07-18T12:30:00.000Z');
const INITIALIZATION_TOKEN = Buffer.alloc(32, 7).toString('base64url');

describe('image-web integration startup', () => {
	it('atomically rotates through the integration service and emits the plaintext token once', async () => {
		const issueCredential = vi.fn().mockResolvedValue({
			epoch: 4,
			expiresAt: EXPIRES_AT,
			token: INITIALIZATION_TOKEN
		});
		const writeInitializationLine = vi.fn();

		await expect(
			initializeIntegrationOnWebStartup({
				issueCredential,
				requestIdFactory: () => 'req_web_startup',
				writeInitializationLine
			})
		).resolves.toBe('issued');

		expect(issueCredential).toHaveBeenCalledTimes(1);
		expect(issueCredential).toHaveBeenCalledWith('req_web_startup');
		expect(writeInitializationLine).toHaveBeenCalledTimes(1);
		const line = String(writeInitializationLine.mock.calls[0]?.[0]);
		expect(line).toContain('epoch 4');
		expect(line).toContain(EXPIRES_AT.toISOString());
		expect(line.split(INITIALIZATION_TOKEN)).toHaveLength(2);
	});

	it('does not emit or replace a credential after the commit decision closes setup', async () => {
		const issueCredential = vi
			.fn()
			.mockRejectedValue(new IntegrationStateError('setup_closed'));
		const writeInitializationLine = vi.fn();

		await expect(
			initializeIntegrationOnWebStartup({
				issueCredential,
				requestIdFactory: () => 'req_web_restart_after_commit',
				writeInitializationLine
			})
		).resolves.toBe('closed');

		expect(issueCredential).toHaveBeenCalledTimes(1);
		expect(writeInitializationLine).not.toHaveBeenCalled();
	});

	it('fails Web startup when the credential rotation cannot be committed', async () => {
		const databaseError = new Error('database unavailable');
		const writeInitializationLine = vi.fn();

		await expect(
			initializeIntegrationOnWebStartup({
				issueCredential: vi.fn().mockRejectedValue(databaseError),
				writeInitializationLine
			})
		).rejects.toBe(databaseError);
		expect(writeInitializationLine).not.toHaveBeenCalled();
	});
});
