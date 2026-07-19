import { randomUUID } from 'node:crypto';

import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { closeDbPool, createDbPool, runMigrations } from '$lib/server/db';
import {
	MODEL_READINESS_TERMINAL_RETENTION_MS,
	MODEL_READINESS_TTL_MS,
	ModelReadinessRepository
} from '$lib/server/integration/model-readiness-repository';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const integrationRevision = 8_000_000_000 + Math.floor(Math.random() * 1_000_000);
const candidateVersion = 8_100_000_000 + Math.floor(Math.random() * 1_000_000);
const webUrl = 'http://10.20.30.40:3000';

describe('model readiness PostgreSQL outbox', () => {
	it('requires a dedicated PostgreSQL database', () => {
		if (!testDatabaseUrl) throw new Error('TEST_DATABASE_URL is required for readiness tests');
	});

	if (!testDatabaseUrl) return;

	let originalControl: {
		availability: string;
		current_candidate_version: string;
		current_revision: string | null;
		lifecycle: 'paired' | 'unconfigured';
	};
	let pool: Pool;
	let repository: ModelReadinessRepository;

	beforeAll(async () => {
		pool = createDbPool(testDatabaseUrl, { max: 6 });
		await runMigrations(pool, { migrationsDir: 'migrations' });
		const control = await pool.query<typeof originalControl>(
			`SELECT availability, current_candidate_version::text,
			        current_revision::text, lifecycle
			 FROM integration_control
			 WHERE singleton = true`
		);
		originalControl = control.rows[0]!;
		await pool.query(
			`INSERT INTO integration_address_candidates
			 (version, public_url, web_url, worker_url)
			 VALUES ($1, $2, $2, $2)`,
			[candidateVersion, webUrl]
		);
		await pool.query(
			`INSERT INTO integration_revisions
			 (revision, promotion_id, local_candidate_version,
			  new_api_installation_id, new_api_candidate_version, svelte_public_url,
			  public_url, web_url, worker_url, candidate_digest, promotion_nonce,
			  web_key_fingerprint, worker_key_fingerprint, phase, prepare_receipt,
			  commit_receipt, ack_receipt, commit_decided_at, expires_at)
			 VALUES
			 ($1, $2, $3, $4, 1, 'https://images.example.test',
			  $5, $5, $5, $6, $7, $8, $9, 'acked', '{}'::jsonb,
			  '{}'::jsonb, '{}'::jsonb, now(), now() + interval '1 day')`,
			[
				integrationRevision,
				randomUUID(),
				candidateVersion,
				randomUUID(),
				webUrl,
				Buffer.alloc(32, 1),
				Buffer.alloc(32, 2),
				Buffer.alloc(32, 3),
				Buffer.alloc(32, 4)
			]
		);
		await pool.query(
			`UPDATE integration_control
			 SET lifecycle = 'paired', current_revision = $1,
			     current_candidate_version = $2, availability = 'available'
			 WHERE singleton = true`,
			[integrationRevision, candidateVersion]
		);
		repository = new ModelReadinessRepository(pool);
	});

	beforeEach(async () => {
		await pool.query('DELETE FROM model_readiness_outbox WHERE integration_revision = $1', [
			integrationRevision
		]);
		await pool.query(
			`UPDATE integration_control
			 SET lifecycle = 'paired', current_revision = $1,
			     current_candidate_version = $2, availability = 'available'
			 WHERE singleton = true`,
			[integrationRevision, candidateVersion]
		);
	});

	afterAll(async () => {
		if (!pool || !originalControl) return;
		await pool.query(
			`UPDATE integration_control
			 SET lifecycle = $1, current_revision = $2,
			     current_candidate_version = $3, availability = $4
			 WHERE singleton = true`,
			[
				originalControl.lifecycle,
				originalControl.current_revision,
				originalControl.current_candidate_version,
				originalControl.availability
			]
		);
		await pool.query('DELETE FROM model_readiness_outbox WHERE integration_revision = $1', [
			integrationRevision
		]);
		await pool.query('DELETE FROM integration_revisions WHERE revision = $1', [integrationRevision]);
		await pool.query('DELETE FROM integration_address_candidates WHERE version = $1', [candidateVersion]);
		await closeDbPool(pool);
	});

	it('serializes concurrent heartbeat creation and refreshes before five minutes', async () => {
		const now = new Date();
		const secondRepository = new ModelReadinessRepository(pool);
		const created = await Promise.all([
			repository.ensureHeartbeat(now),
			secondRepository.ensureHeartbeat(now)
		]);
		expect(created.sort()).toEqual([false, true]);

		const first = await pool.query<{
			catalog_version: string;
			created_at: Date;
			valid_until: Date;
		}>(
			`SELECT catalog_version::text, created_at, valid_until
			 FROM model_readiness_outbox
			 WHERE integration_revision = $1`,
			[integrationRevision]
		);
		expect(first.rows).toHaveLength(1);
		expect(first.rows[0]?.created_at).toEqual(now);
		expect(first.rows[0]?.valid_until.getTime()).toBe(now.getTime() + MODEL_READINESS_TTL_MS);

		await expect(
			repository.ensureHeartbeat(new Date(now.getTime() + 3 * 60 * 1_000 + 59_000))
		).resolves.toBe(false);
		await expect(
			repository.ensureHeartbeat(new Date(now.getTime() + 4 * 60 * 1_000))
		).resolves.toBe(true);
		const count = await pool.query<{ count: string }>(
			`SELECT count(*)::text AS count
			 FROM model_readiness_outbox
			 WHERE integration_revision = $1`,
			[integrationRevision]
		);
		expect(count.rows[0]?.count).toBe('2');
	});

	it('uses SKIP LOCKED so two Web replicas cannot claim the same event', async () => {
		const now = new Date();
		await repository.ensureHeartbeat(now);
		const firstOwner = randomUUID();
		const secondOwner = randomUUID();
		const [first, second] = await Promise.all([
			repository.claim({
				leaseOwner: firstOwner,
				leaseUntil: new Date(now.getTime() + 30_000),
				limit: 1,
				now
			}),
			repository.claim({
				leaseOwner: secondOwner,
				leaseUntil: new Date(now.getTime() + 30_000),
				limit: 1,
				now
			})
		]);
		const claims = [...first, ...second];
		expect(claims).toHaveLength(1);
		const claimed = claims[0]!;
		expect(claimed.webUrl).toBe(webUrl);
		expect(claimed.generatedAt.getTime()).toBe(
			claimed.validUntil.getTime() - MODEL_READINESS_TTL_MS
		);

		await expect(
			repository.markDelivered({
				eventId: claimed.eventId,
				leaseOwner: claimed.leaseOwner === firstOwner ? secondOwner : firstOwner,
				now
			})
		).resolves.toBe(false);
		await expect(
			repository.markDelivered({
				eventId: claimed.eventId,
				leaseOwner: claimed.leaseOwner,
				now
			})
		).resolves.toBe(true);
	});

	it('recovers an expired lease and fences the former owner from retry settlement', async () => {
		const now = new Date();
		await repository.ensureHeartbeat(now);
		const firstOwner = randomUUID();
		const first = await repository.claim({
			leaseOwner: firstOwner,
			leaseUntil: new Date(now.getTime() + 1_000),
			limit: 1,
			now
		});
		expect(first).toHaveLength(1);

		const secondOwner = randomUUID();
		const recovered = await repository.claim({
			leaseOwner: secondOwner,
			leaseUntil: new Date(now.getTime() + 32_000),
			limit: 1,
			now: new Date(now.getTime() + 2_000)
		});
		expect(recovered).toHaveLength(1);
		expect(recovered[0]).toMatchObject({ attemptCount: 2, eventId: first[0]?.eventId });
		await expect(
			repository.scheduleRetry({
				eventId: first[0]!.eventId,
				leaseOwner: firstOwner,
				nextAttemptAt: new Date(now.getTime() + 3_000),
				now: new Date(now.getTime() + 2_000)
			})
		).resolves.toBe('stale');
		await expect(
			repository.scheduleRetry({
				eventId: recovered[0]!.eventId,
				leaseOwner: secondOwner,
				nextAttemptAt: new Date(now.getTime() + 3_000),
				now: new Date(now.getTime() + 2_000)
			})
		).resolves.toBe('retry');
	});

	it('terminalizes expired and non-current revision rows without claiming them', async () => {
		const now = new Date();
		const expiredEvent = randomUUID();
		const oldRevisionEvent = randomUUID();
		const oldCreatedAt = new Date(
			now.getTime() - MODEL_READINESS_TERMINAL_RETENTION_MS - MODEL_READINESS_TTL_MS
		);
		await pool.query(
			`INSERT INTO model_readiness_outbox
			 (event_id, integration_revision, catalog_version, enabled_model_count,
			  ready, valid_until, next_attempt_at, created_at)
			 VALUES
			 ($1, $3, 0, 0, false, $4, $5, $5),
			 ($2, $3 - 1, 0, 0, false, $6, $5, $5)`,
			[
				expiredEvent,
				oldRevisionEvent,
				integrationRevision,
				new Date(now.getTime() - 1_000),
				oldCreatedAt,
				new Date(now.getTime() + MODEL_READINESS_TTL_MS)
			]
		);

		await expect(repository.sweepStale(now)).resolves.toBe(2);
		const rows = await pool.query<{
			lease_owner: string | null;
			next_attempt_at: number;
			state: string;
			terminal_at: Date;
		}>(
			`SELECT state, lease_owner, terminal_at,
			        CASE WHEN next_attempt_at = 'infinity'::timestamptz THEN 1 ELSE 0 END AS next_attempt_at
			 FROM model_readiness_outbox
			 WHERE event_id = ANY($1::uuid[])
			 ORDER BY event_id`,
			[[expiredEvent, oldRevisionEvent]]
		);
		expect(rows.rows).toEqual([
			{ lease_owner: null, next_attempt_at: 1, state: 'failed', terminal_at: now },
			{ lease_owner: null, next_attempt_at: 1, state: 'failed', terminal_at: now }
		]);
		await expect(
			repository.claim({
				leaseOwner: randomUUID(),
				leaseUntil: new Date(now.getTime() + 30_000),
				limit: 10,
				now
			})
		).resolves.toEqual([]);
		await expect(repository.cleanupTerminal(now)).resolves.toBe(0);
	});

	it('cleans terminal rows after 24 hours in bounded batches and retains recent evidence', async () => {
		const now = new Date();
		const oldDelivered = randomUUID();
		const oldFailed = randomUUID();
		const recentDelivered = randomUUID();
		const boundaryFailed = randomUUID();
		const oldTime = new Date(now.getTime() - MODEL_READINESS_TERMINAL_RETENTION_MS - 1_000);
		const boundaryTime = new Date(now.getTime() - MODEL_READINESS_TERMINAL_RETENTION_MS);
		await pool.query(
			`INSERT INTO model_readiness_outbox
			 (event_id, integration_revision, catalog_version, enabled_model_count,
			  ready, valid_until, state, next_attempt_at, created_at, delivered_at, terminal_at)
			 VALUES
			 ($1, $5, 900001, 0, false, $6, 'delivered', $6, $7, $7, $7),
			 ($2, $5, 900002, 0, false, $6, 'failed', 'infinity'::timestamptz, $7, NULL, $7),
			 ($3, $5, 900003, 0, false, $6, 'delivered', $6, $8, $8, $8),
			 ($4, $5, 900004, 0, false, $6, 'failed', 'infinity'::timestamptz, $7, NULL, $9)`,
			[
				oldDelivered,
				oldFailed,
				recentDelivered,
				boundaryFailed,
				integrationRevision,
				new Date(now.getTime() + MODEL_READINESS_TTL_MS),
				oldTime,
				now,
				boundaryTime
			]
		);

		await expect(repository.cleanupTerminal(now, 1)).resolves.toBe(1);
		await expect(repository.cleanupTerminal(now, 1)).resolves.toBe(1);
		await expect(repository.cleanupTerminal(now, 1)).resolves.toBe(0);
		const remaining = await pool.query<{ event_id: string }>(
			`SELECT event_id::text
			 FROM model_readiness_outbox
			 WHERE event_id = ANY($1::uuid[])`,
			[[oldDelivered, oldFailed, recentDelivered, boundaryFailed]]
		);
		expect(remaining.rows.map((row) => row.event_id).sort()).toEqual(
			[recentDelivered, boundaryFailed].sort()
		);
	});
});
