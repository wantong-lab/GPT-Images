import { createHash, randomUUID } from 'node:crypto';

import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDbPool, createDbPool, runMigrations } from '../../../src/lib/server/db';
import { IntegrationStateError } from '../../../src/lib/server/integration/errors';
import type { PairingAgentClient } from '../../../src/lib/server/integration/pairing-client';
import { IntegrationRepository } from '../../../src/lib/server/integration/repository';
import { IntegrationService } from '../../../src/lib/server/integration/service';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const NOW = new Date('2026-07-18T10:00:00.000Z');

function token(fill: number): string {
	return Buffer.alloc(32, fill).toString('base64url');
}

describe('standalone integration bootstrap', () => {
	it('requires a dedicated PostgreSQL database', () => {
		if (!testDatabaseUrl) throw new Error('TEST_DATABASE_URL is required for integration bootstrap tests');
	});

	if (!testDatabaseUrl) return;

	let pool: Pool;

	beforeAll(async () => {
		pool = createDbPool(testDatabaseUrl, { max: 3 });
		await runMigrations(pool, { migrationsDir: 'migrations' });
	});

	beforeEach(async () => {
		await pool.query(
			`TRUNCATE integration_probe_requests, integration_revisions, integration_remote_offers,
			          setup_sessions, initialization_credentials, recovery_sessions,
			          recovery_credentials, integration_address_candidates`
		);
		await pool.query(
			`UPDATE integration_secret_state
			 SET web_key_fingerprint = NULL, worker_key_fingerprint = NULL,
			     pairing_state = 'unverified'
			 WHERE singleton = true`
		);
		await pool.query("DELETE FROM audit_logs WHERE target_type = 'integration'");
		await pool.query(
			`UPDATE integration_control
			 SET lifecycle = 'unconfigured', current_revision = NULL, candidate_phase = 'none',
			     availability = 'unknown', availability_epoch = 0,
			     generation_service_paused = true, current_candidate_version = 0,
			     commit_decision_revision = NULL, initialization_epoch = 0,
			     initialization_closed_at = NULL, break_glass_phase = 'inactive'
			 WHERE singleton = true`
		);
	});

	afterAll(async () => {
		if (pool) await closeDbPool(pool);
	});

	it('stores only an initialization token digest and consumes it exactly once', async () => {
		const issuedToken = token(1);
		const service = new IntegrationService(
			new IntegrationRepository(pool),
			() => NOW,
			(() => {
				const values = [issuedToken, token(2), token(3)];
				return () => values.shift() ?? token(9);
			})()
		);

		const issued = await service.issueInitializationCredential(randomUUID());
		expect(issued).toMatchObject({ epoch: 1, token: issuedToken });
		const stored = await pool.query<{ encoded: string }>(
			"SELECT encode(token_hash, 'hex') AS encoded FROM initialization_credentials"
		);
		expect(stored.rows[0]?.encoded).toHaveLength(64);
		expect(stored.rows[0]?.encoded).not.toContain(issuedToken);

		const session = await service.createSetupSession(issuedToken, randomUUID());
		expect(session.sessionToken).toBe(token(2));
		expect(session.csrfToken).toBe(token(3));
		await expect(service.createSetupSession(issuedToken, randomUUID())).rejects.toMatchObject({
			code: 'invalid_credential'
		});

		const databaseText = await pool.query<{ contains_raw: boolean }>(
			`SELECT EXISTS (
				SELECT 1
				FROM initialization_credentials
				WHERE token_hash::text LIKE '%' || $1 || '%'
			) AS contains_raw`,
			[issuedToken]
		);
		expect(databaseText.rows[0]?.contains_raw).toBe(false);
	});

	it('saves all three addresses atomically and rejects stale candidate versions', async () => {
		const values = [token(4), token(5), token(6)];
		const service = new IntegrationService(
			new IntegrationRepository(pool),
			() => NOW,
			() => values.shift() ?? token(9)
		);
		const issued = await service.issueInitializationCredential(randomUUID());
		const session = await service.createSetupSession(issued.token, randomUUID());
		const samePrivateOrigin = 'http://10.20.30.40:3000';
		const first = await service.saveSetupAddresses({
			addressDraft: {
				publicUrl: samePrivateOrigin,
				webUrl: samePrivateOrigin,
				workerUrl: samePrivateOrigin
			},
			csrfToken: session.csrfToken,
			expectedVersion: 0,
			requestId: randomUUID(),
			sessionToken: session.sessionToken
		});
		expect(first).toEqual({
			publicUrl: samePrivateOrigin,
			version: 1,
			webUrl: samePrivateOrigin,
			workerUrl: samePrivateOrigin
		});

		await expect(
			service.saveSetupAddresses({
				addressDraft: { publicUrl: samePrivateOrigin, webUrl: samePrivateOrigin, workerUrl: samePrivateOrigin },
				csrfToken: session.csrfToken,
				expectedVersion: 0,
				requestId: randomUUID(),
				sessionToken: session.sessionToken
			})
		).rejects.toMatchObject({ code: 'candidate_version_conflict' });
		expect((await service.getSetupState(session.sessionToken)).addressDraft?.version).toBe(1);
	});

	it('keeps the transitional pause setting synchronized in both directions', async () => {
		await pool.query(
			"UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'generation_service_paused'"
		);
		const fromLegacy = await pool.query<{ generation_service_paused: boolean }>(
			'SELECT generation_service_paused FROM integration_control WHERE singleton = true'
		);
		expect(fromLegacy.rows[0]?.generation_service_paused).toBe(false);

		await pool.query(
			'UPDATE integration_control SET generation_service_paused = true WHERE singleton = true'
		);
		const toLegacy = await pool.query<{ value: unknown }>(
			"SELECT value FROM app_settings WHERE key = 'generation_service_paused'"
		);
		expect(toLegacy.rows[0]?.value).toBe(true);
	});

	it('returns the pairing bundle once per setup epoch and persists only fingerprints', async () => {
		const values = [token(20), token(21), token(22)];
		const view = vi.fn().mockResolvedValue({
			webServiceKey: 'a'.repeat(64),
			workerServiceKey: 'b'.repeat(64)
		});
		const service = new IntegrationService(
			new IntegrationRepository(pool),
			() => NOW,
			() => values.shift() ?? token(23),
			{ view } as unknown as PairingAgentClient
		);
		const issued = await service.issueInitializationCredential(randomUUID());
		const session = await service.createSetupSession(issued.token, randomUUID());
		await expect(
			service.viewPairingBundle({
				csrfToken: session.csrfToken,
				requestId: randomUUID(),
				sessionToken: session.sessionToken
			})
		).resolves.toEqual({ webServiceKey: 'a'.repeat(64), workerServiceKey: 'b'.repeat(64) });
		const persisted = await pool.query<{
			pairing_state: string;
			web: string;
			worker: string;
		}>(
			`SELECT pairing_state,
			        encode(web_key_fingerprint, 'hex') AS web,
			        encode(worker_key_fingerprint, 'hex') AS worker
			 FROM integration_secret_state WHERE singleton = true`
		);
		expect(persisted.rows[0]).toMatchObject({
			pairing_state: 'viewed',
			web: createHash('sha256').update('a'.repeat(64)).digest('hex'),
			worker: createHash('sha256').update('b'.repeat(64)).digest('hex')
		});
		await expect(
			service.viewPairingBundle({
				csrfToken: session.csrfToken,
				requestId: randomUUID(),
				sessionToken: session.sessionToken
			})
		).rejects.toMatchObject({ code: 'pairing_bundle_already_viewed' });
		expect(view).toHaveBeenCalledOnce();
	});

	it('freezes the pairing bundle once the promotion is prepared', async () => {
		const values = [token(24), token(25), token(26)];
		const view = vi.fn().mockResolvedValue({
			webServiceKey: 'a'.repeat(64),
			workerServiceKey: 'b'.repeat(64)
		});
		const service = new IntegrationService(
			new IntegrationRepository(pool),
			() => NOW,
			() => values.shift() ?? token(27),
			{ view } as unknown as PairingAgentClient
		);
		const issued = await service.issueInitializationCredential(randomUUID());
		const session = await service.createSetupSession(issued.token, randomUUID());
		await pool.query(
			"UPDATE integration_control SET candidate_phase = 'prepared' WHERE singleton = true"
		);

		await expect(
			service.viewPairingBundle({
				csrfToken: session.csrfToken,
				requestId: randomUUID(),
				sessionToken: session.sessionToken
			})
		).rejects.toMatchObject({ code: 'setup_closed' });
		expect(view).not.toHaveBeenCalled();
	});

	it('rotates setup credentials before commit and permanently closes setup at commit decision', async () => {
		const values = [token(7), token(8), token(9), token(10)];
		const service = new IntegrationService(
			new IntegrationRepository(pool),
			() => NOW,
			() => values.shift() ?? token(11)
		);
		const first = await service.issueInitializationCredential(randomUUID());
		const second = await service.issueInitializationCredential(randomUUID());
		expect(second.epoch).toBe(2);
		await expect(service.createSetupSession(first.token, randomUUID())).rejects.toBeInstanceOf(
			IntegrationStateError
		);
		const session = await service.createSetupSession(second.token, randomUUID());

		await new IntegrationRepository(pool).closeSetupForCommit({
			now: NOW,
			requestId: randomUUID(),
			revision: 1
		});
		await expect(service.issueInitializationCredential(randomUUID())).rejects.toMatchObject({
			code: 'setup_closed'
		});
		await expect(service.getSetupState(session.sessionToken)).rejects.toMatchObject({
			code: 'setup_closed'
		});
		await expect(service.getSetupState(undefined)).rejects.toMatchObject({ code: 'setup_closed' });
		expect(await service.bootstrapStatus()).toBe('reconciling');
	});

	it('issues recovery credentials only for a paired installation and supersedes older issues', async () => {
		const values = [token(10), token(11), token(12), token(13), token(14), token(15), token(16)];
		const service = new IntegrationService(
			new IntegrationRepository(pool),
			() => NOW,
			() => values.shift() ?? token(17)
		);
		await expect(service.issueRecoveryCredential(randomUUID())).rejects.toMatchObject({
			code: 'recovery_unavailable'
		});
		await pool.query(
			`UPDATE integration_control
			 SET lifecycle = 'paired', current_revision = 1, availability = 'unavailable'
			 WHERE singleton = true`
		);
		const first = await service.issueRecoveryCredential(randomUUID());
		const second = await service.issueRecoveryCredential(randomUUID());
		expect(second.epoch).toBe(2);
		await expect(service.createRecoverySession(first.token, randomUUID())).rejects.toMatchObject({
			code: 'invalid_credential'
		});
		const recoverySession = await service.createRecoverySession(second.token, randomUUID());
		expect(recoverySession.sessionToken).toBe(token(15));
		expect(recoverySession.csrfToken).toBe(token(16));
		expect((await service.getRecoveryState(recoverySession.sessionToken)).currentRevision).toBe(1);
	});
});
