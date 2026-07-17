import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';

import { closeDbPool, createDbPool, runMigrations } from '$lib/server/db';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const migrationNames = [
	'0001_initial.sql',
	'0002_session_binding.sql',
	'0003_session_revocation_barriers.sql',
	'0004_job_submission_invariants.sql',
	'0005_worker_execution_invariants.sql'
] as const;

describe('history cleanup migration', () => {
	it('requires TEST_DATABASE_URL; migration upgrade tests never silently skip', () => {
		if (!testDatabaseUrl) {
			throw new Error('TEST_DATABASE_URL is required for history cleanup migration tests');
		}
	});

	if (!testDatabaseUrl) return;

	let controlPool: Pool;
	let migrationPool: Pool;
	let migrationDirectory: string;
	let schemaName: string;
	let inputId: string;
	let imageId: string;

	beforeAll(async () => {
		controlPool = createDbPool(testDatabaseUrl, { max: 2 });
		await controlPool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public');
		schemaName = `history_cleanup_${randomUUID().replaceAll('-', '')}`;
		await controlPool.query(`CREATE SCHEMA ${schemaName}`);

		migrationPool = createDbPool(testDatabaseUrl, {
			max: 3,
			options: `-c search_path=${schemaName},public`
		});
		migrationDirectory = await mkdtemp(join(tmpdir(), 'gpt-images-cleanup-migrations-'));
		for (const name of migrationNames) {
			await copyFile(join('migrations', name), join(migrationDirectory, name));
		}
		await runMigrations(migrationPool, { migrationsDir: migrationDirectory });

		const userId = randomUUID();
		const jobId = randomUUID();
		inputId = randomUUID();
		imageId = randomUUID();
		const oldUpdatedAt = new Date('2026-07-16T03:04:05.000Z');
		await migrationPool.query(
			`INSERT INTO user_profiles
			 (id, new_api_user_id, username, role, status, last_verified_at)
			 VALUES ($1, $2, 'cleanup-upgrade-user', 1, 1, now())`,
			[userId, (BigInt(Date.now()) * 1_000n + 17n).toString()]
		);
		await migrationPool.query(
			`INSERT INTO image_jobs
			 (id, user_id, token_id, mode, status, model, requested_outputs,
			  idempotency_key, request_fingerprint)
			 VALUES ($1, $2, 1, 'edit', 'queued', 'cleanup-upgrade-model', 1, $3, $4)`,
			[jobId, userId, randomUUID(), Buffer.alloc(32, 1)]
		);
		await migrationPool.query(
			`INSERT INTO job_input_files
			 (id, job_id, user_id, kind, position, storage_key, original_name, mime_type,
			  size_bytes, width, height, sha256, delete_state, updated_at)
			 VALUES ($1, $2, $3, 'reference', 0, $4, 'reference.png', 'image/png',
			         1, 1, 1, $5, 'pending', $6)`,
			[
				inputId,
				jobId,
				userId,
				`users/${userId}/${jobId}/${inputId}.png`,
				Buffer.alloc(32, 2),
				oldUpdatedAt
			]
		);
		await migrationPool.query(
			`INSERT INTO generated_images
			 (id, job_id, user_id, position, storage_key, mime_type, size_bytes,
			  width, height, sha256, delete_state, updated_at)
			 VALUES ($1, $2, $3, 0, $4, 'image/png', 1, 1, 1, $5, 'error', $6)`,
			[
				imageId,
				jobId,
				userId,
				`users/${userId}/${jobId}/${imageId}.png`,
				Buffer.alloc(32, 3),
				oldUpdatedAt
			]
		);

		await copyFile(
			join('migrations', '0006_history_cleanup_invariants.sql'),
			join(migrationDirectory, '0006_history_cleanup_invariants.sql')
		);
		const result = await runMigrations(migrationPool, { migrationsDir: migrationDirectory });
		expect(result.applied).toEqual(['0006_history_cleanup_invariants']);
	});

	afterAll(async () => {
		if (migrationPool) await closeDbPool(migrationPool);
		if (controlPool && schemaName) await controlPool.query(`DROP SCHEMA ${schemaName} CASCADE`);
		if (controlPool) await closeDbPool(controlPool);
		if (migrationDirectory) await rm(migrationDirectory, { force: true, recursive: true });
	});

	it('backfills pre-existing pending and error rows without losing retry order', async () => {
		const inputs = await migrationPool.query<{
			cleanup_attempts: number;
			delete_state: string;
			next_matches_updated: boolean;
		}>(
			`SELECT cleanup_attempts, delete_state, next_cleanup_at = updated_at AS next_matches_updated
			 FROM job_input_files WHERE id = $1`,
			[inputId]
		);
		const images = await migrationPool.query<{
			cleanup_attempts: number;
			delete_state: string;
			next_matches_updated: boolean;
		}>(
			`SELECT cleanup_attempts, delete_state, next_cleanup_at = updated_at AS next_matches_updated
			 FROM generated_images WHERE id = $1`,
			[imageId]
		);

		expect(inputs.rows[0]).toEqual({
			cleanup_attempts: 0,
			delete_state: 'pending',
			next_matches_updated: true
		});
		expect(images.rows[0]).toEqual({
			cleanup_attempts: 0,
			delete_state: 'error',
			next_matches_updated: true
		});
	});

	it('enforces durable cleanup state, lease and stable error-code invariants on both file tables', async () => {
		for (const [table, id] of [
			['job_input_files', inputId],
			['generated_images', imageId]
		] as const) {
			await expect(
				migrationPool.query(`UPDATE ${table} SET next_cleanup_at = NULL WHERE id = $1`, [id])
			).rejects.toThrow();
			await expect(
				migrationPool.query(`UPDATE ${table} SET cleanup_lease_id = $2 WHERE id = $1`, [
					id,
					randomUUID()
				])
			).rejects.toThrow();
			await expect(
				migrationPool.query(`UPDATE ${table} SET cleanup_attempts = -1 WHERE id = $1`, [id])
			).rejects.toThrow();
			await expect(
				migrationPool.query(`UPDATE ${table} SET cleanup_error_code = 'retry-failed' WHERE id = $1`, [
					id
				])
			).rejects.toThrow();

			const leaseId = randomUUID();
			await expect(
				migrationPool.query(
					`UPDATE ${table}
					 SET cleanup_attempts = cleanup_attempts + 1,
					     cleanup_lease_id = $2,
					     cleanup_lease_expires_at = now() + interval '1 minute',
					     cleanup_error_code = 'STORAGE_DELETE_FAILED'
					 WHERE id = $1`,
					[id, leaseId]
				)
			).resolves.toMatchObject({ rowCount: 1 });
			await expect(
				migrationPool.query(
					`UPDATE ${table}
					 SET delete_state = 'deleted', storage_key = NULL, deleted_at = now()
					 WHERE id = $1`,
					[id]
				)
			).rejects.toThrow();
			await expect(
				migrationPool.query(
					`UPDATE ${table}
					 SET delete_state = 'deleted', storage_key = NULL, deleted_at = now(),
					     next_cleanup_at = NULL, cleanup_lease_id = NULL,
					     cleanup_lease_expires_at = NULL, cleanup_error_code = NULL
					 WHERE id = $1`,
					[id]
				)
			).resolves.toMatchObject({ rowCount: 1 });
		}
	});

	it('installs visible-history, retention and deterministic cleanup cursor indexes', async () => {
		const expected = new Set([
			'generated_images_cleanup_ready_idx',
			'generated_images_retention_cursor_idx',
			'generated_images_user_active_history_idx',
			'image_jobs_hidden_cursor_idx',
			'image_jobs_status_created_idx',
			'image_jobs_visible_history_idx',
			'job_input_files_cleanup_ready_idx'
		]);
		const indexes = await migrationPool.query<{ indexname: string }>(
			`SELECT indexname
			 FROM pg_indexes
			 WHERE schemaname = current_schema()
			   AND indexname = ANY($1::text[])`,
			[[...expected]]
		);

		expect(new Set(indexes.rows.map((row) => row.indexname))).toEqual(expected);
	});
});
