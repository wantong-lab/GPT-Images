import { randomUUID } from 'node:crypto';

import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
	AdminIntegrationConflictError,
	AdminRepository
} from '$lib/server/admin/repository';
import { closeDbPool, createDbPool, runMigrations } from '$lib/server/db';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

describe('admin integration address repository', () => {
	it('requires a dedicated PostgreSQL database', () => {
		if (!testDatabaseUrl) {
			throw new Error('TEST_DATABASE_URL is required for admin integration address tests');
		}
	});

	if (!testDatabaseUrl) return;

	let actorId: string;
	let pool: Pool;
	let repository: AdminRepository;

	beforeAll(async () => {
		pool = createDbPool(testDatabaseUrl, { max: 4 });
		await runMigrations(pool, { migrationsDir: 'migrations' });
		actorId = randomUUID();
		await pool.query(
			`INSERT INTO user_profiles
			 (id, new_api_user_id, username, role, status, last_verified_at)
			 VALUES ($1, $2, 'integration-address-admin', 100, 1, now())`,
			[actorId, (BigInt(Date.now()) * 1_000n).toString()]
		);
		repository = new AdminRepository(pool);
	});

	beforeEach(async () => {
		await pool.query("DELETE FROM audit_logs WHERE target_type = 'integration'");
		await pool.query(
			`UPDATE integration_control
			 SET lifecycle = 'unconfigured', current_revision = NULL,
			     candidate_phase = 'none', availability = 'unknown',
			     availability_epoch = 0, current_candidate_version = 0,
			     commit_decision_revision = NULL, initialization_closed_at = NULL
			 WHERE singleton = true`
		);
		await pool.query(
			`TRUNCATE integration_probe_requests, integration_revisions,
			          integration_remote_offers, integration_address_candidates`
		);
	});

	afterAll(async () => {
		if (!pool) return;
		await pool.query("DELETE FROM audit_logs WHERE target_type = 'integration'");
		await pool.query('DELETE FROM user_profiles WHERE id = $1', [actorId]);
		await closeDbPool(pool);
	});

	it('atomically creates a three-address candidate and a redacted audit record', async () => {
		expect(await repository.getIntegrationAddresses()).toEqual({
			availability: 'unknown',
			candidate_phase: 'none',
			candidate_version: 0,
			current_revision: null,
			new_api_public_url: null,
			new_api_web_url: null,
			new_api_worker_url: null
		});

		const requestId = randomUUID();
		const result = await repository.updateIntegrationAddresses({
			actorId,
			expectedCandidateVersion: 0,
			publicUrl: 'https://new-api.example.test',
			requestId,
			webUrl: 'http://10.20.30.40:3000',
			workerUrl: 'http://10.20.30.41:3000'
		});

		expect(result).toEqual({
			availability: 'unknown',
			candidate_phase: 'draft',
			candidate_version: 1,
			current_revision: null,
			new_api_public_url: 'https://new-api.example.test',
			new_api_web_url: 'http://10.20.30.40:3000',
			new_api_worker_url: 'http://10.20.30.41:3000'
		});
		expect(await repository.getIntegrationAddresses()).toEqual(result);

		const audit = await pool.query<{
			action: string;
			after: Record<string, unknown>;
			before: Record<string, unknown>;
			request_id: string;
		}>(
			`SELECT action, after, before, request_id
			 FROM audit_logs
			 WHERE target_type = 'integration' AND target_id = 'new-api-addresses'`
		);
		expect(audit.rows).toEqual([
			expect.objectContaining({
				action: 'integration.addresses.update',
				after: {
					candidate_version: 1,
					public_url: 'https://new-api.example.test',
					web_url: 'http://10.20.30.40:3000',
					worker_url: 'http://10.20.30.41:3000'
				},
				before: {
					candidate_version: 0,
					public_url: null,
					web_url: null,
					worker_url: null
				},
				request_id: requestId
			})
		]);
	});

	it('serializes concurrent compare-and-swap updates so exactly one candidate wins', async () => {
		const updates = await Promise.allSettled([
			repository.updateIntegrationAddresses({
				actorId,
				expectedCandidateVersion: 0,
				publicUrl: 'http://10.0.0.2:3000',
				requestId: randomUUID(),
				webUrl: 'http://10.0.0.2:3000',
				workerUrl: 'http://10.0.0.2:3000'
			}),
			repository.updateIntegrationAddresses({
				actorId,
				expectedCandidateVersion: 0,
				publicUrl: 'http://10.0.0.3:3000',
				requestId: randomUUID(),
				webUrl: 'http://10.0.0.3:3000',
				workerUrl: 'http://10.0.0.3:3000'
			})
		]);

		expect(updates.filter((update) => update.status === 'fulfilled')).toHaveLength(1);
		const rejected = updates.find((update) => update.status === 'rejected');
		expect(rejected).toMatchObject({ reason: expect.any(AdminIntegrationConflictError) });
		expect(
			(await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM integration_address_candidates'))
				.rows[0]?.count
		).toBe('1');
	});

	it.each(['probing', 'prepared', 'committing', 'awaiting_ack'] as const)(
		'rejects address edits while the candidate phase is %s',
		async (candidatePhase) => {
			await repository.updateIntegrationAddresses({
				actorId,
				expectedCandidateVersion: 0,
				publicUrl: 'https://new-api.example.test',
				requestId: randomUUID(),
				webUrl: 'http://10.20.30.40:3000',
				workerUrl: 'http://10.20.30.41:3000'
			});
			await pool.query(
				'UPDATE integration_control SET candidate_phase = $1 WHERE singleton = true',
				[candidatePhase]
			);

			await expect(
				repository.updateIntegrationAddresses({
					actorId,
					expectedCandidateVersion: 1,
					publicUrl: 'https://replacement.example.test',
					requestId: randomUUID(),
					webUrl: 'http://10.20.30.50:3000',
					workerUrl: 'http://10.20.30.51:3000'
				})
			).rejects.toBeInstanceOf(AdminIntegrationConflictError);
			expect((await repository.getIntegrationAddresses()).candidate_version).toBe(1);
		}
	);
});
