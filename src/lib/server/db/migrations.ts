import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import type { Pool, PoolClient } from 'pg';

const MIGRATION_FILENAME = /^(\d{4}_[a-z0-9][a-z0-9_-]*)\.sql$/i;
const MIGRATION_LOCK_KEY = 'image-platform:postgres:migrations';
const HISTORY_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version text PRIMARY KEY,
  checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
  applied_at timestamptz NOT NULL DEFAULT now()
)`;

export type MigrationFile = Readonly<{
	version: string;
	filename: string;
	sql: string;
	checksum: string;
}>;

export type MigrationRunResult = Readonly<{
	applied: readonly string[];
	skipped: number;
}>;

export class MigrationChecksumError extends Error {
	readonly version: string;

	constructor(version: string) {
		super(`Migration checksum mismatch for ${version}`);
		this.name = 'MigrationChecksumError';
		this.version = version;
	}
}

export class MigrationOrderError extends Error {
	constructor() {
		super('Applied migrations are not an ordered prefix of the current migration files');
		this.name = 'MigrationOrderError';
	}
}

function migrationVersion(filename: string): string | undefined {
	return MIGRATION_FILENAME.exec(filename)?.[1];
}

export async function loadMigrationFiles(migrationsDir = resolve(process.cwd(), 'migrations')): Promise<
	readonly MigrationFile[]
> {
	const entries = await readdir(migrationsDir, { withFileTypes: true });
	const files: MigrationFile[] = [];

	for (const entry of entries) {
		if (!entry.isFile()) continue;
		const version = migrationVersion(entry.name);
		if (!version) continue;

		const sql = await readFile(join(migrationsDir, entry.name), 'utf8');
		if (!sql.trim()) throw new Error(`Migration ${entry.name} is empty`);

		files.push({
			version,
			filename: entry.name,
			sql,
			checksum: createHash('sha256').update(sql).digest('hex')
		});
	}
	if (files.length === 0) throw new Error('No migration SQL files were found');

	files.sort((left, right) => left.version.localeCompare(right.version));
	const versions = new Set<string>();
	for (const file of files) {
		if (versions.has(file.version)) throw new Error(`Duplicate migration version ${file.version}`);
		versions.add(file.version);
	}

	return files;
}

async function acquireMigrationLock(client: PoolClient): Promise<void> {
	await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [MIGRATION_LOCK_KEY]);
}

async function releaseMigrationLock(client: PoolClient): Promise<void> {
	await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [MIGRATION_LOCK_KEY]);
}

/** Apply immutable SQL files under one PostgreSQL advisory lock. */
export async function runMigrations(
	pool: Pool,
	options: { migrationsDir?: string } = {}
): Promise<MigrationRunResult> {
	const files = await loadMigrationFiles(options.migrationsDir);
	const client = await pool.connect();
	let lockHeld = false;
	let destroyClient = false;

	try {
		try {
			await acquireMigrationLock(client);
			lockHeld = true;
		} catch (error) {
			destroyClient = true;
			throw error;
		}
		await client.query(HISTORY_TABLE_SQL);

		const historyResult = await client.query<{ version: string; checksum: string }>(
			'SELECT version, checksum FROM schema_migrations ORDER BY version'
		);
		for (const [index, historyEntry] of historyResult.rows.entries()) {
			const expected = files[index];
			if (!expected || expected.version !== historyEntry.version) {
				throw new MigrationOrderError();
			}
			if (expected.checksum !== historyEntry.checksum) {
				throw new MigrationChecksumError(expected.version);
			}
		}

		const applied: string[] = [];
		const skipped = historyResult.rows.length;

		for (const migration of files.slice(skipped)) {
			await client.query('BEGIN');
			try {
				await client.query(migration.sql);
				await client.query(
					`INSERT INTO schema_migrations (version, checksum)
					 VALUES ($1, $2)`,
					[migration.version, migration.checksum]
				);
				await client.query('COMMIT');
			} catch (error) {
				try {
					await client.query('ROLLBACK');
				} catch {
					destroyClient = true;
				}
				throw error;
			}

			applied.push(migration.version);
		}

		return { applied, skipped };
	} finally {
		if (lockHeld && !destroyClient) {
			try {
				await releaseMigrationLock(client);
			} catch {
				destroyClient = true;
			}
		}
		client.release(destroyClient);
	}
}
