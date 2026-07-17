import { randomUUID } from 'node:crypto';
import { access, chmod, mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';

import { closeDbPool, createDbPool, runMigrations } from '$lib/server/db';
import { CleanupRepository } from '$lib/server/jobs/cleanup-repository';
import {
	ImageCleanupCoordinator,
	ORPHAN_MINIMUM_AGE_MS,
	type CleanupLogger
} from '$lib/server/jobs/cleanup-service';
import { HistoryRepository } from '$lib/server/jobs/history-repository';
import { FileStorage } from '$lib/server/storage';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const baseNow = new Date('2026-07-17T12:00:00.000Z');

interface StoredFixture {
	id: string;
	key: string;
	sizeBytes: number;
}

function externalUserId(): string {
	return (BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 15)}`) + 1n).toString();
}

describe('history cleanup PostgreSQL and file storage integration', () => {
	it('requires TEST_DATABASE_URL; storage cleanup integration never silently skips', () => {
		if (!testDatabaseUrl) {
			throw new Error('TEST_DATABASE_URL is required for history storage cleanup integration tests');
		}
	});

	if (!testDatabaseUrl) return;

	let cleanup: CleanupRepository;
	let clockNow = new Date(baseNow);
	let controlPool: Pool;
	let history: HistoryRepository;
	let pool: Pool;
	let schemaName: string;
	let storage: FileStorage;
	let storageRoot: string;
	let currentTargets: string[] = [];
	let currentUsers: string[] = [];

	function absoluteStoragePath(relativePath: string): string {
		return join(storageRoot, ...relativePath.split('/'));
	}

	async function createUser(): Promise<string> {
		const userId = randomUUID();
		await pool.query(
			`INSERT INTO user_profiles
			 (id, new_api_user_id, username, role, status, last_verified_at)
			 VALUES ($1, $2, $3, 1, 1, $4)`,
			[userId, externalUserId(), `history-storage-${userId}`, baseNow]
		);
		await pool.query('INSERT INTO storage_accounts (user_id) VALUES ($1)', [userId]);
		currentUsers.push(userId);
		return userId;
	}

	async function createTerminalJob(userId: string): Promise<string> {
		const jobId = randomUUID();
		await pool.query(
			`INSERT INTO image_jobs
			 (id, user_id, token_id, mode, status, prompt, model, params, requested_outputs,
			  reservation_bytes, idempotency_key, request_fingerprint, finished_at,
			  created_at, updated_at)
			 VALUES ($1, $2, 7, 'edit', 'succeeded', 'draw private harbor', 'gpt-image-1',
			         $3::jsonb, 2, 0, $4, $5, $6, $6, $6)`,
			[
				jobId,
				userId,
				JSON.stringify({ output_format: 'png', quality: 'high' }),
				randomUUID(),
				Buffer.alloc(32, 1),
				baseNow
			]
		);
		currentTargets.push(jobId);
		return jobId;
	}

	async function addResult(
		userId: string,
		jobId: string,
		position: number,
		sizeBytes: number
	): Promise<StoredFixture> {
		const id = randomUUID();
		const file = await storage.put({
			data: Buffer.alloc(sizeBytes, position + 1),
			extension: 'png',
			fileId: id,
			jobId,
			userId
		});
		await pool.query(
			`INSERT INTO generated_images
			 (id, job_id, user_id, position, storage_key, mime_type, size_bytes,
			  width, height, sha256, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, 'image/png', $6, 1, 1, $7, $8, $8)`,
			[id, jobId, userId, position, file.key, sizeBytes, Buffer.from(file.sha256, 'hex'), baseNow]
		);
		await pool.query(
			'UPDATE storage_accounts SET result_bytes = result_bytes + $2 WHERE user_id = $1',
			[userId, sizeBytes]
		);
		currentTargets.push(id);
		return { id, key: file.key, sizeBytes };
	}

	async function addInput(userId: string, jobId: string, sizeBytes: number): Promise<StoredFixture> {
		const id = randomUUID();
		const file = await storage.put({
			data: Buffer.alloc(sizeBytes, 7),
			extension: 'png',
			fileId: id,
			jobId,
			userId
		});
		await pool.query(
			`INSERT INTO job_input_files
			 (id, job_id, user_id, kind, position, storage_key, original_name, mime_type,
			  size_bytes, width, height, sha256, created_at, updated_at)
			 VALUES ($1, $2, $3, 'reference', 0, $4, 'reference.png', 'image/png',
			         $5, 1, 1, $6, $7, $7)`,
			[id, jobId, userId, file.key, sizeBytes, Buffer.from(file.sha256, 'hex'), baseNow]
		);
		await pool.query(
			'UPDATE storage_accounts SET temporary_bytes = temporary_bytes + $2 WHERE user_id = $1',
			[userId, sizeBytes]
		);
		currentTargets.push(id);
		return { id, key: file.key, sizeBytes };
	}

	function coordinator(
		cleanupStorage: Pick<
			FileStorage,
			'delete' | 'deleteEmptyDirectory' | 'deleteTemporary' | 'listObjects'
		> = storage,
		logger: CleanupLogger = { warn: () => undefined }
	): ImageCleanupCoordinator {
		return new ImageCleanupCoordinator({
			batchSize: 50,
			leaseDurationMs: 1_000,
			leaseId: randomUUID,
			logger,
			now: () => new Date(clockNow),
			repository: cleanup,
			storage: cleanupStorage
		});
	}

	async function account(userId: string): Promise<{
		reserved_bytes: string;
		result_bytes: string;
		temporary_bytes: string;
	}> {
		const result = await pool.query<{
			reserved_bytes: string;
			result_bytes: string;
			temporary_bytes: string;
		}>(
			`SELECT reserved_bytes::text, result_bytes::text, temporary_bytes::text
			 FROM storage_accounts WHERE user_id = $1`,
			[userId]
		);
		if (!result.rows[0]) throw new Error('storage account fixture is missing');
		return result.rows[0];
	}

	beforeAll(async () => {
		controlPool = createDbPool(testDatabaseUrl, { max: 2 });
		await controlPool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public');
		schemaName = `history_storage_${randomUUID().replaceAll('-', '')}`;
		await controlPool.query(`CREATE SCHEMA ${schemaName}`);
		pool = createDbPool(testDatabaseUrl, {
			max: 8,
			options: `-c search_path=${schemaName},public`
		});
		await runMigrations(pool, { migrationsDir: 'migrations' });
	});

	beforeEach(async () => {
		clockNow = new Date(baseNow);
		currentTargets = [];
		currentUsers = [];
		storageRoot = await mkdtemp(join(tmpdir(), 'history-cleanup-storage-'));
		await chmod(storageRoot, 0o700);
		storage = new FileStorage({ root: storageRoot });
		history = new HistoryRepository(pool, () => new Date(clockNow));
		cleanup = new CleanupRepository(pool, () => new Date(clockNow));
	});

	afterEach(async () => {
		try {
			if (currentTargets.length > 0 || currentUsers.length > 0) {
				await pool.query(
					`DELETE FROM audit_logs
					 WHERE actor_user_id = ANY($1::uuid[]) OR target_id = ANY($2::text[])`,
					[currentUsers, currentTargets]
				);
			}
			if (currentUsers.length > 0) {
				await pool.query('DELETE FROM generated_images WHERE user_id = ANY($1::uuid[])', [
					currentUsers
				]);
				await pool.query('DELETE FROM job_input_files WHERE user_id = ANY($1::uuid[])', [
					currentUsers
				]);
				await pool.query('DELETE FROM image_jobs WHERE user_id = ANY($1::uuid[])', [currentUsers]);
				await pool.query('DELETE FROM storage_accounts WHERE user_id = ANY($1::uuid[])', [
					currentUsers
				]);
				await pool.query('DELETE FROM user_profiles WHERE id = ANY($1::uuid[])', [currentUsers]);
			}
		} finally {
			if (storageRoot) await rm(storageRoot, { force: true, recursive: true });
		}
	});

	afterAll(async () => {
		if (pool) await closeDbPool(pool);
		if (controlPool && schemaName) await controlPool.query(`DROP SCHEMA ${schemaName} CASCADE`);
		if (controlPool) await closeDbPool(controlPool);
	});

	it('uses owner predicates for reads, cancellation and both delete entry points', async () => {
		const ownerId = await createUser();
		const attackerId = await createUser();
		const jobId = await createTerminalJob(ownerId);
		const image = await addResult(ownerId, jobId, 0, 19);

		await expect(history.get(jobId, attackerId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
		await expect(history.getOwnedImage(image.id, attackerId)).rejects.toMatchObject({
			code: 'NOT_FOUND'
		});
		await expect(history.cancel(jobId, attackerId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
		await expect(
			history.requestJobDelete({
				actorUserId: attackerId,
				jobId,
				requestId: 'req_idor_job_delete',
				userId: attackerId
			})
		).rejects.toMatchObject({ code: 'NOT_FOUND' });
		await expect(
			history.requestImageDelete({
				actorUserId: attackerId,
				imageId: image.id,
				requestId: 'req_idor_image_delete',
				userId: attackerId
			})
		).rejects.toMatchObject({ code: 'NOT_FOUND' });

		await expect(history.list({ userId: attackerId })).resolves.toMatchObject({ items: [] });
		await expect(history.get(jobId, ownerId)).resolves.toMatchObject({ id: jobId });
		await expect(storage.stat(image.key)).resolves.toMatchObject({ sizeBytes: 19 });
		const unchanged = await pool.query<{ delete_state: string; hidden_at: Date | null }>(
			`SELECT i.delete_state, j.hidden_at
			 FROM generated_images i JOIN image_jobs j ON j.id = i.job_id
			 WHERE i.id = $1`,
			[image.id]
		);
		expect(unchanged.rows[0]).toEqual({ delete_state: 'active', hidden_at: null });
		expect(await account(ownerId)).toEqual({
			reserved_bytes: '0',
			result_bytes: '19',
			temporary_bytes: '0'
		});
	});

	it('completes a single-image delete physically and leaves sibling data and prompt intact', async () => {
		const userId = await createUser();
		const jobId = await createTerminalJob(userId);
		const removed = await addResult(userId, jobId, 0, 31);
		const retained = await addResult(userId, jobId, 1, 17);
		const input = await addInput(userId, jobId, 13);

		await expect(
			history.requestImageDelete({
				actorUserId: userId,
				imageId: removed.id,
				requestId: 'req_single_image_delete',
				userId
			})
		).resolves.toEqual({ alreadyPending: false, pendingFiles: 1 });
		await expect(history.getOwnedImage(removed.id, userId)).rejects.toMatchObject({
			code: 'DELETE_PENDING'
		});
		expect(await account(userId)).toEqual({
			reserved_bytes: '0',
			result_bytes: '48',
			temporary_bytes: '13'
		});

		await expect(coordinator().runOnce()).resolves.toMatchObject({
			claimed: 1,
			completed: 1,
			deferred: 0
		});

		await expect(storage.stat(removed.key)).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND' });
		await expect(storage.stat(retained.key)).resolves.toMatchObject({ sizeBytes: 17 });
		await expect(storage.stat(input.key)).resolves.toMatchObject({ sizeBytes: 13 });
		expect(await account(userId)).toEqual({
			reserved_bytes: '0',
			result_bytes: '17',
			temporary_bytes: '13'
		});
		const state = await pool.query<{
			delete_state: string;
			params: unknown;
			prompt: string | null;
			storage_key: string | null;
		}>(
			`SELECT i.delete_state, i.storage_key, j.prompt, j.params
			 FROM generated_images i JOIN image_jobs j ON j.id = i.job_id
			 WHERE i.id = $1`,
			[removed.id]
		);
		expect(state.rows[0]).toEqual({
			delete_state: 'deleted',
			params: { output_format: 'png', quality: 'high' },
			prompt: 'draw private harbor',
			storage_key: null
		});
	});

	it('keeps result and temporary quota charged across physical deletion failures, then retries', async () => {
		const userId = await createUser();
		const jobId = await createTerminalJob(userId);
		const image = await addResult(userId, jobId, 0, 40);
		const input = await addInput(userId, jobId, 20);

		await history.requestJobDelete({
			actorUserId: userId,
			jobId,
			requestId: 'req_failed_physical_delete',
			userId
		});
		let failPhysicalDelete = true;
		const retryingStorage: Pick<
			FileStorage,
			'delete' | 'deleteEmptyDirectory' | 'deleteTemporary' | 'listObjects'
		> = {
			delete: async (key) => {
				if (failPhysicalDelete) throw new Error('simulated storage failure');
				await storage.delete(key);
			},
			deleteEmptyDirectory: (relativePath) => storage.deleteEmptyDirectory(relativePath),
			deleteTemporary: (relativePath) => storage.deleteTemporary(relativePath),
			listObjects: (options) => storage.listObjects(options)
		};

		await expect(coordinator(retryingStorage).runOnce()).resolves.toMatchObject({
			claimed: 2,
			completed: 0,
			deferred: 2
		});
		expect(await account(userId)).toEqual({
			reserved_bytes: '0',
			result_bytes: '40',
			temporary_bytes: '20'
		});
		await expect(storage.stat(image.key)).resolves.toMatchObject({ sizeBytes: 40 });
		await expect(storage.stat(input.key)).resolves.toMatchObject({ sizeBytes: 20 });
		const failed = await pool.query<{
			cleanup_attempts: number;
			cleanup_error_code: string;
			delete_state: string;
		}>(
			`SELECT cleanup_attempts, cleanup_error_code, delete_state
			 FROM generated_images WHERE id = $1
			 UNION ALL
			 SELECT cleanup_attempts, cleanup_error_code, delete_state
			 FROM job_input_files WHERE id = $2`,
			[image.id, input.id]
		);
		expect(failed.rows).toEqual([
			{ cleanup_attempts: 1, cleanup_error_code: 'STORAGE_DELETE_FAILED', delete_state: 'error' },
			{ cleanup_attempts: 1, cleanup_error_code: 'STORAGE_DELETE_FAILED', delete_state: 'error' }
		]);

		await expect(coordinator(retryingStorage).runOnce()).resolves.toMatchObject({ claimed: 0 });
		clockNow = new Date(baseNow.getTime() + 15_000);
		failPhysicalDelete = false;
		await expect(coordinator(retryingStorage).runOnce()).resolves.toMatchObject({
			claimed: 2,
			completed: 2,
			deferred: 0
		});

		await expect(storage.stat(image.key)).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND' });
		await expect(storage.stat(input.key)).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND' });
		expect(await account(userId)).toEqual({
			reserved_bytes: '0',
			result_bytes: '0',
			temporary_bytes: '0'
		});
		const hidden = await pool.query<{ params: unknown; prompt: string | null }>(
			'SELECT prompt, params FROM image_jobs WHERE id = $1',
			[jobId]
		);
		expect(hidden.rows[0]).toEqual({ params: null, prompt: null });
	});

	it('fences an interrupted lease and makes quota settlement idempotent after ENOENT', async () => {
		const userId = await createUser();
		const jobId = await createTerminalJob(userId);
		const image = await addResult(userId, jobId, 0, 23);
		await history.requestImageDelete({
			actorUserId: userId,
			imageId: image.id,
			requestId: 'req_interrupted_delete',
			userId
		});

		const firstLease = randomUUID();
		const firstClaims = await cleanup.claim({ leaseDurationMs: 1_000, leaseId: firstLease, limit: 10 });
		expect(firstClaims).toHaveLength(1);
		const firstClaim = firstClaims[0]!;
		await storage.delete(firstClaim.storageKey);
		expect(await account(userId)).toMatchObject({ result_bytes: '23' });

		clockNow = new Date(baseNow.getTime() + 1_001);
		const secondLease = randomUUID();
		const secondClaims = await cleanup.claim({
			leaseDurationMs: 1_000,
			leaseId: secondLease,
			limit: 10
		});
		expect(secondClaims).toHaveLength(1);
		const secondClaim = secondClaims[0]!;
		expect(secondClaim).toMatchObject({ attempt: 2, id: image.id });
		await expect(cleanup.complete(firstClaim, firstLease)).resolves.toBe(false);
		expect(await account(userId)).toMatchObject({ result_bytes: '23' });

		await expect(storage.delete(secondClaim.storageKey)).resolves.toBeUndefined();
		await expect(cleanup.complete(secondClaim, secondLease)).resolves.toBe(true);
		await expect(cleanup.complete(secondClaim, secondLease)).resolves.toBe(false);
		await expect(cleanup.complete(firstClaim, firstLease)).resolves.toBe(false);
		expect(await account(userId)).toEqual({
			reserved_bytes: '0',
			result_bytes: '0',
			temporary_bytes: '0'
		});
		const finalState = await pool.query<{
			cleanup_attempts: number;
			delete_state: string;
			storage_key: string | null;
		}>('SELECT cleanup_attempts, delete_state, storage_key FROM generated_images WHERE id = $1', [
			image.id
		]);
		expect(finalState.rows[0]).toEqual({
			cleanup_attempts: 2,
			delete_state: 'deleted',
			storage_key: null
		});
	});

	it('deletes only unreferenced canonical and staging files at least 24 hours old', async () => {
		const userId = await createUser();
		const jobId = await createTerminalJob(userId);
		const referenced = await addResult(userId, jobId, 0, 5);
		const orphanOld = await storage.put({
			data: Buffer.from('old'),
			extension: 'png',
			fileId: randomUUID(),
			jobId,
			userId
		});
		const orphanAtCutoff = await storage.put({
			data: Buffer.from('cutoff'),
			extension: 'png',
			fileId: randomUUID(),
			jobId,
			userId
		});
		const orphanFresh = await storage.put({
			data: Buffer.from('fresh'),
			extension: 'png',
			fileId: randomUUID(),
			jobId,
			userId
		});
		const temporaryOld = `users/${userId}/${jobId}/.${randomUUID()}.png.${randomUUID()}.tmp`;
		const temporaryAtCutoff = `users/${userId}/${jobId}/.${randomUUID()}.png.${randomUUID()}.tmp`;
		const temporaryFresh = `users/${userId}/${jobId}/.${randomUUID()}.png.${randomUUID()}.tmp`;
		for (const relativePath of [temporaryOld, temporaryAtCutoff, temporaryFresh]) {
			await writeFile(absoluteStoragePath(relativePath), Buffer.from('temporary'), { mode: 0o600 });
		}

		const cutoff = new Date(baseNow.getTime() - ORPHAN_MINIMUM_AGE_MS);
		const old = new Date(cutoff.getTime() - 1_000);
		const fresh = new Date(cutoff.getTime() + 1_000);
		await utimes(absoluteStoragePath(referenced.key), old, old);
		await utimes(absoluteStoragePath(orphanOld.key), old, old);
		await utimes(absoluteStoragePath(orphanAtCutoff.key), cutoff, cutoff);
		await utimes(absoluteStoragePath(orphanFresh.key), fresh, fresh);
		await utimes(absoluteStoragePath(temporaryOld), old, old);
		await utimes(absoluteStoragePath(temporaryAtCutoff), cutoff, cutoff);
		await utimes(absoluteStoragePath(temporaryFresh), fresh, fresh);

		await expect(coordinator().runOnce()).resolves.toMatchObject({
			claimed: 0,
			orphansDeleted: 2,
			orphansExamined: 7,
			temporaryDeleted: 2
		});

		await expect(storage.stat(referenced.key)).resolves.toMatchObject({ sizeBytes: 5 });
		await expect(storage.stat(orphanOld.key)).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND' });
		await expect(storage.stat(orphanAtCutoff.key)).rejects.toMatchObject({
			code: 'STORAGE_NOT_FOUND'
		});
		await expect(storage.stat(orphanFresh.key)).resolves.toMatchObject({ sizeBytes: 5 });
		await expect(access(absoluteStoragePath(temporaryOld))).rejects.toMatchObject({ code: 'ENOENT' });
		await expect(access(absoluteStoragePath(temporaryAtCutoff))).rejects.toMatchObject({
			code: 'ENOENT'
		});
		await access(absoluteStoragePath(temporaryFresh));
	});

	it('removes pre-existing empty canonical directories only after the orphan grace period', async () => {
		const userId = randomUUID();
		const jobId = randomUUID();
		const jobDirectory = `users/${userId}/${jobId}`;
		const userDirectory = `users/${userId}`;
		await mkdir(absoluteStoragePath(jobDirectory), { mode: 0o700, recursive: true });
		const old = new Date(baseNow.getTime() - ORPHAN_MINIMUM_AGE_MS - 1);
		await utimes(absoluteStoragePath(jobDirectory), old, old);

		await expect(coordinator().runOnce()).resolves.toMatchObject({
			emptyDirectoriesDeleted: 1,
			orphansExamined: 1
		});
		await expect(access(absoluteStoragePath(jobDirectory))).rejects.toMatchObject({ code: 'ENOENT' });
		await expect(access(absoluteStoragePath(userDirectory))).rejects.toMatchObject({ code: 'ENOENT' });
	});
});
