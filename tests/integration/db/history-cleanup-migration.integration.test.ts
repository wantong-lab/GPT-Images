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
const upgradeMigrationNames = [
	'0007_cleanup_scheduler_fairness.sql',
	'0008_retry_input_read_leases.sql',
	'0009_cleanup_maintenance_cursors.sql'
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
	let jobId: string;
	let userId: string;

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

		userId = randomUUID();
		jobId = randomUUID();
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

		for (const name of upgradeMigrationNames) {
			await copyFile(join('migrations', name), join(migrationDirectory, name));
		}
		const upgrade = await runMigrations(migrationPool, { migrationsDir: migrationDirectory });
		expect(upgrade.applied).toEqual(upgradeMigrationNames.map((name) => name.slice(0, -4)));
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

	it('upgrades an existing 0006 schema through durable scheduler, retry lease and cursor state', async () => {
		const migrations = await migrationPool.query<{ version: string }>(
			'SELECT version FROM schema_migrations ORDER BY version'
		);
		expect(migrations.rows.slice(-4)).toEqual([
			{ version: '0006_history_cleanup_invariants' },
			{ version: '0007_cleanup_scheduler_fairness' },
			{ version: '0008_retry_input_read_leases' },
			{ version: '0009_cleanup_maintenance_cursors' }
		]);

		const tables = await migrationPool.query<{ table_name: string }>(
			`SELECT table_name
			 FROM information_schema.tables
			 WHERE table_schema = current_schema()
			   AND table_name = ANY($1::text[])`,
			[['cleanup_scheduler_turns', 'job_input_read_leases', 'cleanup_maintenance_cursors']]
		);
		expect(new Set(tables.rows.map((row) => row.table_name))).toEqual(
			new Set(['cleanup_scheduler_turns', 'job_input_read_leases', 'cleanup_maintenance_cursors'])
		);

		const retryColumn = await migrationPool.query<{ data_type: string; is_nullable: string }>(
			`SELECT data_type, is_nullable
			 FROM information_schema.columns
			 WHERE table_schema = current_schema()
			   AND table_name = 'job_input_files'
			   AND column_name = 'retry_read_lease_expires_at'`
		);
		expect(retryColumn.rows).toEqual([{ data_type: 'timestamp with time zone', is_nullable: 'YES' }]);

		const turns = await migrationPool.query<{ next_kind: string; phase: string }>(
			'SELECT phase, next_kind FROM cleanup_scheduler_turns ORDER BY phase'
		);
		expect(turns.rows).toEqual([
			{ next_kind: 'input', phase: 'claim' },
			{ next_kind: 'input', phase: 'schedule' }
		]);
		await expect(
			migrationPool.query("UPDATE cleanup_scheduler_turns SET next_kind = 'other' WHERE phase = 'claim'")
		).rejects.toThrow();
		await expect(
			migrationPool.query("INSERT INTO cleanup_scheduler_turns (phase, next_kind) VALUES ('other', 'input')")
		).rejects.toThrow();

		const leaseId = randomUUID();
		const createdAt = new Date('2026-07-17T12:00:00.000Z');
		const expiresAt = new Date(createdAt.getTime() + 60_000);
		await expect(
			migrationPool.query(
				`INSERT INTO job_input_read_leases
				 (lease_id, source_job_id, user_id, expires_at, created_at)
				 VALUES ($1, $2, $3, $4, $5)`,
				[leaseId, jobId, userId, expiresAt, createdAt]
			)
		).resolves.toMatchObject({ rowCount: 1 });
		await expect(
			migrationPool.query(
				`INSERT INTO job_input_read_leases
				 (lease_id, source_job_id, user_id, expires_at, created_at)
				 VALUES ($1, $2, $3, $4, $5)`,
				[randomUUID(), jobId, userId, expiresAt, createdAt]
			)
		).rejects.toThrow();
		await expect(
			migrationPool.query('UPDATE job_input_read_leases SET expires_at = created_at WHERE lease_id = $1', [
				leaseId
			])
		).rejects.toThrow();
		await expect(
			migrationPool.query('UPDATE job_input_read_leases SET source_job_id = $2 WHERE lease_id = $1', [
				leaseId,
				randomUUID()
			])
		).rejects.toThrow();

		const cursors = await migrationPool.query<{
			cursor: string | null;
			lease_expires_at: Date | null;
			lease_id: string | null;
			stream: string;
		}>(
			`SELECT stream, cursor, lease_id, lease_expires_at
			 FROM cleanup_maintenance_cursors ORDER BY stream`
		);
		expect(cursors.rows).toEqual([
			{ cursor: null, lease_expires_at: null, lease_id: null, stream: 'orphan' },
			{ cursor: null, lease_expires_at: null, lease_id: null, stream: 'storage_account' }
		]);
		await expect(
			migrationPool.query(
				"UPDATE cleanup_maintenance_cursors SET lease_id = $1 WHERE stream = 'orphan'",
				[randomUUID()]
			)
		).rejects.toThrow();
		await expect(
			migrationPool.query(
				"UPDATE cleanup_maintenance_cursors SET cursor = $1 WHERE stream = 'orphan'",
				['invalid\ncursor']
			)
		).rejects.toThrow();
		await expect(
			migrationPool.query("INSERT INTO cleanup_maintenance_cursors (stream) VALUES ('other')")
		).rejects.toThrow();
	});
});
