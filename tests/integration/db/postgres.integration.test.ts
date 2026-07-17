import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
	checkDatabase,
	closeDbPool,
	createDbPool,
	loadMigrationFiles,
	MigrationChecksumError,
	runMigrations,
	withTransaction
} from '../../../src/lib/server/db/index';
import type { Pool } from 'pg';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

describe('PostgreSQL integration', () => {
	it('requires TEST_DATABASE_URL; integration tests never silently skip', () => {
		if (!testDatabaseUrl) {
			throw new Error(
				'TEST_DATABASE_URL is required for PostgreSQL integration tests (start the independent image PostgreSQL service first)'
			);
		}
	});

	if (!testDatabaseUrl) return;

	let pool: Pool;

	beforeAll(async () => {
		pool = createDbPool(testDatabaseUrl, { max: 3 });
		await runMigrations(pool, { migrationsDir: 'migrations' });
	});

	afterAll(async () => {
		if (pool) await closeDbPool(pool);
	});

	it('is idempotent and installs documented defaults and indexes', async () => {
		const secondRun = await runMigrations(pool, { migrationsDir: 'migrations' });
		expect(secondRun.applied).toEqual([]);
		expect(secondRun.skipped).toBeGreaterThanOrEqual(1);

		const defaults = await pool.query<{ key: string; value: unknown }>(
			`SELECT key, value
			 FROM app_settings
			 ORDER BY key`
		);
		const values = new Map(defaults.rows.map((row) => [row.key, row.value]));
		expect(defaults.rowCount).toBe(9);

		expect(values.get('default_quota_bytes')).toBe(5_368_709_120);
		expect(values.get('retention_days')).toBe(0);
		expect(values.get('per_user_running_limit')).toBe(1);
		expect(values.get('per_user_queued_limit')).toBe(3);
		expect(values.get('worker_concurrency')).toBe(4);
		expect(values.get('max_outputs_per_job')).toBe(10);
		expect(values.get('generation_service_paused')).toBe(true);
		expect(values.get('new_api_public_url')).toBe(null);
		expect(values.get('new_api_internal_url')).toBe(null);

		const indexes = await pool.query<{ indexname: string }>(
			`SELECT indexname
			 FROM pg_indexes
			 WHERE schemaname = current_schema()
				AND indexname IN ('image_jobs_history_idx', 'image_jobs_status_lease_idx',
					'generated_images_retention_idx', 'user_sessions_expires_idx')`
		);
		expect(new Set(indexes.rows.map((row) => row.indexname)).size).toBe(4);
	});

	it('reports ready only when the application schema exists on the active search path', async () => {
		expect(await checkDatabase(pool)).toEqual({ ok: true });
		const client = await pool.connect();
		try {
			await client.query('BEGIN');
			await client.query('SET LOCAL search_path TO pg_temp');
			expect(await checkDatabase(client)).toEqual({ ok: false });
		} finally {
			await client.query('ROLLBACK');
			client.release();
		}
	});

	it('rejects checksum tampering instead of silently accepting a changed migration', async () => {
		const [migration] = await loadMigrationFiles('migrations');
		if (!migration) throw new Error('initial migration fixture is missing');
		const tamperedChecksum = 'f'.repeat(64);

		await pool.query('UPDATE schema_migrations SET checksum = $1 WHERE version = $2', [
			tamperedChecksum,
			migration.version
		]);
		try {
			await expect(runMigrations(pool, { migrationsDir: 'migrations' })).rejects.toBeInstanceOf(
				MigrationChecksumError
			);
		} finally {
			await pool.query('UPDATE schema_migrations SET checksum = $1 WHERE version = $2', [
				migration.checksum,
				migration.version
			]);
		}
	});

	it('rejects invalid app setting JSON types and unsafe numeric values', async () => {
		const invalidValues: Array<[string, unknown]> = [
			['default_quota_bytes', -1],
			['default_quota_bytes', 9_007_199_254_740_992],
			['retention_days', 1.5],
			['retention_days', 36_501],
			['worker_concurrency', 0],
			['max_outputs_per_job', 11],
			['max_outputs_per_job', 32_768],
			['new_api_internal_url', { url: 'http://new-api:3000' }],
			['generation_service_paused', 'true']
		];

		for (const [key, value] of invalidValues) {
			await expect(
				pool.query('UPDATE app_settings SET value = $2::jsonb WHERE key = $1', [key, JSON.stringify(value)])
			).rejects.toThrow();
		}

		await expect(
			pool.query("UPDATE app_settings SET value = '36500'::jsonb WHERE key = 'retention_days'")
		).resolves.toMatchObject({ rowCount: 1 });
		await pool.query("UPDATE app_settings SET value = '0'::jsonb WHERE key = 'retention_days'");
	});

	it('enforces the absolute output count limit on persisted jobs', async () => {
		const userId = randomUUID();
		const newApiUserId = Math.floor(Date.now() / 1000) + Math.floor(Math.random() * 100_000);
		await pool.query(
			`INSERT INTO user_profiles
				 (id, new_api_user_id, username, role, status, last_verified_at)
				 VALUES ($1, $2, $3, 1, 1, now())`,
			[userId, newApiUserId, `integration-${userId}`]
		);
		try {
			await expect(
				pool.query(
					`INSERT INTO image_jobs
						 (user_id, token_id, mode, status, model, requested_outputs,
						  idempotency_key, request_fingerprint)
						 VALUES ($1, 1, 'generation', 'queued', 'test-model', 11, $2, $3)`,
					[userId, randomUUID(), Buffer.alloc(32)]
				)
			).rejects.toThrow();
		} finally {
			await pool.query('DELETE FROM user_profiles WHERE id = $1', [userId]);
		}
	});

	it('keeps transaction work on one client and rolls back failed writes', async () => {
		const userId = randomUUID();
		await expect(
			withTransaction(pool, async (client) => {
				await client.query(
					`INSERT INTO user_profiles
					 (id, new_api_user_id, username, role, status, last_verified_at)
					 VALUES ($1, $2, $3, 1, 1, now())`,
					[userId, Math.floor(Date.now() / 1000), `integration-${userId}`]
				);
				throw new Error('intentional integration rollback');
			})
		).rejects.toThrow('intentional integration rollback');

		const row = await pool.query('SELECT 1 FROM user_profiles WHERE id = $1', [userId]);
		expect(row.rowCount).toBe(0);
	});

	it('enforces ten active references per job in PostgreSQL', async () => {
		const userId = randomUUID();
		const jobId = randomUUID();
		const newApiUserId = Math.floor(Date.now() / 1000) + Math.floor(Math.random() * 100_000);

		try {
			await withTransaction(pool, async (client) => {
				await client.query(
					`INSERT INTO user_profiles
					 (id, new_api_user_id, username, role, status, last_verified_at)
					 VALUES ($1, $2, $3, 1, 1, now())`,
					[userId, newApiUserId, `integration-${userId}`]
				);
				await client.query('INSERT INTO storage_accounts (user_id) VALUES ($1)', [userId]);
				await client.query(
					`INSERT INTO image_jobs
					 (id, user_id, token_id, mode, status, model, requested_outputs,
					  idempotency_key, request_fingerprint)
					 VALUES ($1, $2, 1, 'edit', 'queued', 'test-model', 1, $3, $4)`,
					[jobId, userId, randomUUID(), Buffer.alloc(32)]
				);
			});

			for (let position = 0; position < 10; position += 1) {
				const fileId = randomUUID();
				await pool.query(
					`INSERT INTO job_input_files
					 (id, job_id, user_id, kind, position, storage_key, original_name, mime_type,
					  size_bytes, width, height, sha256)
					 VALUES ($1, $2, $3, 'reference', $4, $5, 'ref.png', 'image/png', 1, 1, 1, $6)`,
					[fileId, jobId, userId, position, `users/${userId}/${jobId}/${fileId}.png`, Buffer.alloc(32)]
				);
			}

			const overflowId = randomUUID();
			await expect(
				pool.query(
					`INSERT INTO job_input_files
					 (id, job_id, user_id, kind, position, storage_key, original_name, mime_type,
					  size_bytes, width, height, sha256)
					 VALUES ($1, $2, $3, 'reference', 0, $4, 'ref.png', 'image/png', 1, 1, 1, $5)`,
					[overflowId, jobId, userId, `users/${userId}/${jobId}/${overflowId}.png`, Buffer.alloc(32)]
				)
			).rejects.toThrow('at most 10 active reference files');

			const imageId = randomUUID();
			await expect(
				pool.query(
					`INSERT INTO generated_images
					 (id, job_id, user_id, position, storage_key, mime_type, size_bytes, width, height, sha256)
					 VALUES ($1, $2, $3, 0, $4, 'image/png', 1, 1, 1, $5)`,
					[imageId, jobId, userId, `users/${userId}/${jobId}/${randomUUID()}.png`, Buffer.alloc(32)]
				)
			).rejects.toThrow();

			await expect(pool.query('DELETE FROM user_profiles WHERE id = $1', [userId])).rejects.toThrow();
		} finally {
			await pool.query('DELETE FROM job_input_files WHERE job_id = $1', [jobId]);
			await pool.query('DELETE FROM image_jobs WHERE id = $1', [jobId]);
			await pool.query('DELETE FROM user_profiles WHERE id = $1', [userId]);
		}
	});

	it('enforces billing consistency and mandatory admin image access reasons', async () => {
		const userId = randomUUID();
		const jobId = randomUUID();
		const attemptId = randomUUID();
		const requestId = `img_${randomUUID()}`;
		try {
			await pool.query(
				`INSERT INTO user_profiles
				 (id, new_api_user_id, username, role, status, last_verified_at)
				 VALUES ($1, $2, $3, 100, 1, now())`,
				[userId, Date.now() * 1_000 + Math.floor(Math.random() * 1_000), `billing-${userId}`]
			);
			await expect(
				pool.query(
					`INSERT INTO image_jobs
					 (user_id, token_id, mode, status, model, requested_outputs, reservation_bytes,
					  idempotency_key, request_fingerprint, finished_at)
					 VALUES ($1, 1, 'generation', 'failed', 'test-model', 1, 1, $2, $3, now())`,
					[userId, randomUUID(), Buffer.alloc(32)]
				)
			).rejects.toThrow();
			await expect(
				pool.query(
					`INSERT INTO job_attempts
					 (job_id, attempt_number, request_id, status, finished_at)
					 VALUES ($1, 2, $2, 'succeeded', now())`,
					[jobId, `invalid-${randomUUID()}`]
				)
			).rejects.toThrow();
			await pool.query(
				`INSERT INTO image_jobs
				 (id, user_id, token_id, mode, status, model, requested_outputs,
				  idempotency_key, request_fingerprint)
				 VALUES ($1, $2, 1, 'generation', 'queued', 'test-model', 1, $3, $4)`,
				[jobId, userId, randomUUID(), Buffer.alloc(32)]
			);
			await pool.query(
				`INSERT INTO job_attempts
				 (id, job_id, attempt_number, request_id, status, request_dispatched_at, finished_at)
				 VALUES ($1, $2, 1, $3, 'succeeded', now(), now())`,
				[attemptId, jobId, requestId]
			);

			await expect(
				pool.query(
					`INSERT INTO job_billing_records
					 (job_id, attempt_id, request_id, model, net_quota, status, observed_at)
					 VALUES ($1, $2, $3, 'test-model', 999, 'found', now())`,
					[jobId, attemptId, `mismatch-${randomUUID()}`]
				)
			).rejects.toThrow();
			await expect(
				pool.query(
					`INSERT INTO audit_logs
					 (actor_user_id, action, target_type, target_id, reason, request_id)
					 VALUES ($1, 'admin_image.access', 'user', $2, 'wrong target', $3)`,
					[userId, randomUUID(), `audit-${randomUUID()}`]
				)
			).rejects.toThrow();
			await pool.query(
				`INSERT INTO job_billing_records
				 (job_id, attempt_id, request_id, model, consume_quota, refund_quota,
				  net_quota, status, observed_at)
				 VALUES ($1, $2, $3, 'test-model', 10, 3, 7, 'found', now())`,
				[jobId, attemptId, requestId]
			);

			await expect(
				pool.query(
					`INSERT INTO audit_logs
					 (actor_user_id, action, target_type, target_id, request_id)
					 VALUES ($1, 'admin_image.access', 'image', $2, $3)`,
					[userId, randomUUID(), `audit-${randomUUID()}`]
				)
			).rejects.toThrow();
			await pool.query(
				`INSERT INTO audit_logs
				 (actor_user_id, action, target_type, target_id, reason, request_id)
				 VALUES ($1, 'admin_image.access', 'image', $2, 'incident investigation', $3)`,
				[userId, randomUUID(), `audit-${randomUUID()}`]
			);
		} finally {
			await pool.query('DELETE FROM audit_logs WHERE actor_user_id = $1', [userId]);
			await pool.query('DELETE FROM job_billing_records WHERE job_id = $1', [jobId]);
			await pool.query('DELETE FROM job_attempts WHERE job_id = $1', [jobId]);
			await pool.query('DELETE FROM image_jobs WHERE id = $1', [jobId]);
			await pool.query('DELETE FROM user_profiles WHERE id = $1', [userId]);
		}
	});

	it('prevents retry lineage from crossing user ownership', async () => {
		const firstUserId = randomUUID();
		const secondUserId = randomUUID();
		const sourceJobId = randomUUID();
		try {
			await pool.query(
				`INSERT INTO user_profiles
				 (id, new_api_user_id, username, role, status, last_verified_at)
				 VALUES
				 ($1, $3, 'first-user', 1, 1, now()),
				 ($2, $4, 'second-user', 1, 1, now())`,
				[
					firstUserId,
					secondUserId,
					Date.now() * 1_000 + Math.floor(Math.random() * 100),
					Date.now() * 1_000 + 1_000 + Math.floor(Math.random() * 100)
				]
			);
			await pool.query(
				`INSERT INTO image_jobs
				 (id, user_id, token_id, mode, status, model, requested_outputs,
				  idempotency_key, request_fingerprint)
				 VALUES ($1, $2, 1, 'generation', 'queued', 'test-model', 1, $3, $4)`,
				[sourceJobId, firstUserId, randomUUID(), Buffer.alloc(32)]
			);

			await expect(
				pool.query(
					`INSERT INTO image_jobs
					 (user_id, token_id, mode, status, model, requested_outputs,
					  idempotency_key, request_fingerprint, retry_of_job_id)
					 VALUES ($1, 1, 'generation', 'queued', 'test-model', 1, $2, $3, $4)`,
					[secondUserId, randomUUID(), Buffer.alloc(32), sourceJobId]
				)
			).rejects.toThrow();
		} finally {
			await pool.query('DELETE FROM image_jobs WHERE id = $1', [sourceJobId]);
			await pool.query('DELETE FROM user_profiles WHERE id = ANY($1::uuid[])', [
				[firstUserId, secondUserId]
			]);
		}
	});
});
