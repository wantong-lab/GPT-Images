import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	loadMigrationFiles,
	MigrationChecksumError,
	MigrationOrderError,
	runMigrations
} from '$lib/server/db/migrations';

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function migrationDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), 'image-platform-migrations-'));
	temporaryDirectories.push(directory);
	return directory;
}

describe('database migrations', () => {
	it('loads sorted SQL files and computes a deterministic SHA-256 checksum', async () => {
		const directory = await migrationDirectory();
		const sql = 'CREATE TABLE migration_probe (id integer);\n';
		await writeFile(join(directory, '0002_second.sql'), 'SELECT 2;\n');
		await writeFile(join(directory, '0001_first.sql'), sql);
		await writeFile(join(directory, 'README.md'), 'ignored');

		const files = await loadMigrationFiles(directory);

		expect(files.map((file) => file.version)).toEqual(['0001_first', '0002_second']);
		expect(files[0]?.checksum).toBe(createHash('sha256').update(sql).digest('hex'));
	});

	it('fails closed when the configured directory contains no migrations', async () => {
		const directory = await migrationDirectory();
		await writeFile(join(directory, 'README.md'), 'not a migration');

		await expect(loadMigrationFiles(directory)).rejects.toThrow('No migration SQL files');
	});

	it('takes the advisory lock and records applied migrations on the same client', async () => {
		const directory = await migrationDirectory();
		await writeFile(join(directory, '0001_first.sql'), 'SELECT 1;\n');
		const queries: string[] = [];
		const client = {
			query: vi.fn(async (sql: string) => {
				queries.push(sql);
				if (sql.startsWith('SELECT version, checksum')) return { rows: [] };
				return { rows: [] };
			}),
			release: vi.fn()
		};
		const pool = { connect: vi.fn(async () => client) };

		const result = await runMigrations(pool as never, { migrationsDir: directory });

		expect(result).toEqual({ applied: ['0001_first'], skipped: 0 });
		expect(queries[0]).toContain('pg_advisory_lock');
		expect(queries).toContain('BEGIN');
		expect(queries).toContain('COMMIT');
		expect(queries.at(-1)).toContain('pg_advisory_unlock');
		expect(client.release).toHaveBeenCalledWith(false);
	});

	it('rejects a changed SQL file after its version has been applied', async () => {
		const directory = await migrationDirectory();
		const originalSql = 'SELECT 1;\n';
		const changedSql = 'SELECT 2;\n';
		await writeFile(join(directory, '0001_first.sql'), changedSql);
		const checksum = createHash('sha256').update(originalSql).digest('hex');
		const client = {
			query: vi.fn(async (sql: string) => {
				if (sql.startsWith('SELECT version, checksum')) {
					return { rows: [{ version: '0001_first', checksum }] };
				}
				return { rows: [] };
			}),
			release: vi.fn()
		};
		const pool = { connect: vi.fn(async () => client) };

		await expect(runMigrations(pool as never, { migrationsDir: directory })).rejects.toBeInstanceOf(
			MigrationChecksumError
		);
	});

	it('rejects migration history that is not an ordered prefix of the files', async () => {
		const directory = await migrationDirectory();
		await writeFile(join(directory, '0001_first.sql'), 'SELECT 1;\n');
		await writeFile(join(directory, '0002_second.sql'), 'SELECT 2;\n');
		const client = {
			query: vi.fn(async (sql: string) => {
				if (sql.startsWith('SELECT version, checksum')) {
					return { rows: [{ version: '0002_second', checksum: 'f'.repeat(64) }] };
				}
				return { rows: [] };
			}),
			release: vi.fn()
		};
		const pool = { connect: vi.fn(async () => client) };

		await expect(runMigrations(pool as never, { migrationsDir: directory })).rejects.toBeInstanceOf(
			MigrationOrderError
		);
	});

	it('destroys a client when rollback fails and preserves the migration error', async () => {
		const directory = await migrationDirectory();
		await writeFile(join(directory, '0001_first.sql'), 'BROKEN MIGRATION;\n');
		const original = new Error('migration statement failed');
		const client = {
			query: vi.fn(async (sql: string) => {
				if (sql.startsWith('SELECT version, checksum')) return { rows: [] };
				if (sql === 'BROKEN MIGRATION;\n') throw original;
				if (sql === 'ROLLBACK') throw new Error('connection lost during rollback');
				return { rows: [] };
			}),
			release: vi.fn()
		};
		const pool = { connect: vi.fn(async () => client) };

		await expect(runMigrations(pool as never, { migrationsDir: directory })).rejects.toBe(original);
		expect(client.release).toHaveBeenCalledWith(true);
	});

	it('destroys a client when the advisory lock cannot be released', async () => {
		const directory = await migrationDirectory();
		await writeFile(join(directory, '0001_first.sql'), 'SELECT 1;\n');
		const client = {
			query: vi.fn(async (sql: string) => {
				if (sql.startsWith('SELECT version, checksum')) return { rows: [] };
				if (sql.includes('pg_advisory_unlock')) throw new Error('unlock failed');
				return { rows: [] };
			}),
			release: vi.fn()
		};
		const pool = { connect: vi.fn(async () => client) };

		await expect(runMigrations(pool as never, { migrationsDir: directory })).resolves.toEqual({
			applied: ['0001_first'],
			skipped: 0
		});
		expect(client.release).toHaveBeenCalledWith(true);
	});
});
