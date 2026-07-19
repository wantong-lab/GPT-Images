import { describe, expect, it, vi } from 'vitest';

import { IntegrationStateError } from '$lib/server/integration/errors';
import { initializeIntegrationWebProcess } from '$lib/server/integration/startup';

const credential = {
	epoch: 1,
	expiresAt: new Date('2026-07-18T10:30:00.000Z'),
	token: 'a'.repeat(43)
};

describe('model readiness Web startup', () => {
	it('starts readiness only after the initialization credential transaction commits', async () => {
		const calls: string[] = [];
		const issueCredential = vi.fn(async () => {
			calls.push('credential');
			return credential;
		});
		const startReadiness = vi.fn(() => calls.push('readiness'));

		await expect(
			initializeIntegrationWebProcess({
				issueCredential,
				startReadiness,
				writeInitializationLine: vi.fn()
			})
		).resolves.toBe('issued');
		expect(calls).toEqual(['credential', 'readiness']);
	});

	it('starts readiness after setup is permanently closed', async () => {
		const startReadiness = vi.fn();

		await expect(
			initializeIntegrationWebProcess({
				issueCredential: vi.fn().mockRejectedValue(new IntegrationStateError('setup_closed')),
				startReadiness,
				writeInitializationLine: vi.fn()
			})
		).resolves.toBe('closed');
		expect(startReadiness).toHaveBeenCalledOnce();
	});

	it('does not start background delivery when credential rotation is indeterminate', async () => {
		const startReadiness = vi.fn();
		const databaseError = new Error('database unavailable');

		await expect(
			initializeIntegrationWebProcess({
				issueCredential: vi.fn().mockRejectedValue(databaseError),
				startReadiness,
				writeInitializationLine: vi.fn()
			})
		).rejects.toBe(databaseError);
		expect(startReadiness).not.toHaveBeenCalled();
	});
});
