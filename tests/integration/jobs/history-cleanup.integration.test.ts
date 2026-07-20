import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';

import { closeDbPool, createDbPool, runMigrations } from '$lib/server/db';
import { CleanupRepository } from '$lib/server/jobs/cleanup-repository';
import { ImageCleanupCoordinator } from '$lib/server/jobs/cleanup-service';
import { ExecutionRepository } from '$lib/server/jobs/execution-repository';
import { HistoryRepository } from '$lib/server/jobs/history-repository';
import { FileStorage } from '$lib/server/storage';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const baseNow = new Date('2026-07-17T12:00:00.000Z');
let nextNewApiUserId = BigInt(Date.now()) * 10_000n;

function externalUserId(): string {
	nextNewApiUserId += 1n;
	return nextNewApiUserId.toString();
}

interface CreatedJob {
	imageId: string | null;
	imageKey: string | null;
	inputId: string | null;
	inputKey: string | null;
	jobId: string;
	workerLeaseId: string | null;
}

describe('history, cancellation and cleanup integration', () => {
	it('requires TEST_DATABASE_URL; history integration tests never silently skip', () => {
		if (!testDatabaseUrl) throw new Error('TEST_DATABASE_URL is required for history integration tests');
	});

	if (!testDatabaseUrl) return;

	let pool: Pool;
	let clockNow = new Date(baseNow);
	let history: HistoryRepository;
	let cleanup: CleanupRepository;
	let storage: FileStorage;
	let storageRoot: string;
	let currentUsers: string[] = [];
	const allUsers = new Set<string>();

	async function createUser(): Promise<string> {
		const userId = randomUUID();
		await pool.query(
			`INSERT INTO user_profiles
			 (id, new_api_user_id, username, role, status, last_verified_at)
			 VALUES ($1, $2, $3, 1, 1, $4)`,
			[userId, externalUserId(), `history-${userId}`, baseNow]
		);
		await pool.query('INSERT INTO storage_accounts (user_id) VALUES ($1)', [userId]);
		currentUsers.push(userId);
		allUsers.add(userId);
		return userId;
	}

	async function createJob(
		userId: string,
		options: {
			conversationId?: string;
			imageBytes?: number;
			imageExpiresAt?: Date | null;
			inputBytes?: number;
			inputExpiresAt?: Date | null;
			reservationBytes?: number;
			status?: 'cancelled' | 'failed' | 'processing' | 'queued' | 'succeeded' | 'uncertain';
		} = {}
	): Promise<CreatedJob> {
		const jobId = randomUUID();
		const status = options.status ?? 'succeeded';
		const terminal = !['queued', 'processing'].includes(status);
		const reservationBytes = terminal ? 0 : (options.reservationBytes ?? 100);
		const workerLeaseId = status === 'processing' ? randomUUID() : null;
		await pool.query(
			`INSERT INTO image_jobs
			 (id, user_id, token_id, mode, status, prompt, model, params, requested_outputs,
			  reservation_bytes, idempotency_key, request_fingerprint, processing_started_at,
			  lease_expires_at, worker_lease_id, finished_at, created_at, updated_at)
			 VALUES ($1, $2, 7, 'generation', $3, 'draw private lighthouse', 'gpt-image-1',
			         $4::jsonb, 1, $5, $6, $7,
			         $8, $9, $10, $11, $12, $12)`,
			[
				jobId,
				userId,
				status,
				JSON.stringify({ output_format: 'png' }),
				reservationBytes,
				randomUUID(),
				Buffer.alloc(32, 1),
				status === 'processing' ? new Date(baseNow.getTime() - 1_000) : null,
				status === 'processing' ? new Date(baseNow.getTime() + 120_000) : null,
				workerLeaseId,
				terminal ? baseNow : null,
				baseNow
			]
		);
		if (options.conversationId) {
			await pool.query('UPDATE image_jobs SET conversation_id = $2 WHERE id = $1', [
				jobId,
				options.conversationId
			]);
		}

		let imageId: string | null = null;
		let imageKey: string | null = null;
		const imageBytes = options.imageBytes ?? 0;
		if (imageBytes > 0) {
			imageId = randomUUID();
			imageKey = `users/${userId}/${jobId}/${imageId}.png`;
			await storage.put({
				data: Buffer.alloc(imageBytes, 3),
				extension: 'png',
				fileId: imageId,
				jobId,
				userId
			});
			await pool.query(
				`INSERT INTO generated_images
				 (id, job_id, user_id, position, storage_key, mime_type, size_bytes,
				  width, height, sha256, expires_at, created_at, updated_at)
				 VALUES ($1, $2, $3, 0, $4, 'image/png', $5, 1, 1, $6, $7, $8, $8)`,
				[
					imageId,
					jobId,
					userId,
					imageKey,
					imageBytes,
					Buffer.alloc(32, 3),
					options.imageExpiresAt ?? null,
					baseNow
				]
			);
		}

		let inputId: string | null = null;
		let inputKey: string | null = null;
		const inputBytes = options.inputBytes ?? 0;
		if (inputBytes > 0) {
			inputId = randomUUID();
			inputKey = `users/${userId}/${jobId}/${inputId}.png`;
			await storage.put({
				data: Buffer.alloc(inputBytes, 4),
				extension: 'png',
				fileId: inputId,
				jobId,
				userId
			});
			await pool.query(
				`INSERT INTO job_input_files
				 (id, job_id, user_id, kind, position, storage_key, original_name, mime_type,
				  size_bytes, width, height, sha256, expires_at, created_at, updated_at)
				 VALUES ($1, $2, $3, 'reference', 0, $4, 'reference.png', 'image/png',
				         $5, 1, 1, $6, $7, $8, $8)`,
				[
					inputId,
					jobId,
					userId,
					inputKey,
					inputBytes,
					Buffer.alloc(32, 4),
					options.inputExpiresAt ?? null,
					baseNow
				]
			);
		}
		await pool.query(
			`UPDATE storage_accounts
			 SET result_bytes = result_bytes + $2,
			     temporary_bytes = temporary_bytes + $3,
			     reserved_bytes = reserved_bytes + $4
			 WHERE user_id = $1`,
			[userId, imageBytes, inputBytes, reservationBytes]
		);
		return { imageId, imageKey, inputId, inputKey, jobId, workerLeaseId };
	}

	async function cleanupUsers(ids: readonly string[]): Promise<void> {
		if (ids.length === 0) return;
		await pool.query(
			`DELETE FROM audit_logs
			 WHERE actor_user_id = ANY($1::uuid[])
			    OR (target_type = 'user' AND target_id = ANY($2::text[]))
			    OR (
			      target_type = 'job'
			      AND target_id IN (
			        SELECT id::text FROM image_jobs WHERE user_id = ANY($1::uuid[])
			      )
			    )
			    OR (
			      target_type = 'image'
			      AND target_id IN (
			        SELECT id::text FROM generated_images WHERE user_id = ANY($1::uuid[])
			      )
			    )`,
			[ids, ids]
		);
		await pool.query(
			'DELETE FROM job_billing_records WHERE job_id IN (SELECT id FROM image_jobs WHERE user_id = ANY($1::uuid[]))',
			[ids]
		);
		await pool.query('DELETE FROM generated_images WHERE user_id = ANY($1::uuid[])', [ids]);
		await pool.query(
			'DELETE FROM job_attempts WHERE job_id IN (SELECT id FROM image_jobs WHERE user_id = ANY($1::uuid[]))',
			[ids]
		);
		await pool.query('DELETE FROM job_input_files WHERE user_id = ANY($1::uuid[])', [ids]);
		await pool.query('DELETE FROM image_jobs WHERE user_id = ANY($1::uuid[])', [ids]);
		await pool.query('DELETE FROM user_storage_quotas WHERE user_id = ANY($1::uuid[])', [ids]);
		await pool.query('DELETE FROM storage_accounts WHERE user_id = ANY($1::uuid[])', [ids]);
		await pool.query('DELETE FROM user_profiles WHERE id = ANY($1::uuid[])', [ids]);
		for (const id of ids) allUsers.delete(id);
	}

	beforeAll(async () => {
		pool = createDbPool(testDatabaseUrl, { max: 8 });
		await runMigrations(pool, { migrationsDir: 'migrations' });
	});

	beforeEach(async () => {
		clockNow = new Date(baseNow);
		currentUsers = [];
		await pool.query(
			`UPDATE cleanup_maintenance_cursors
			 SET cursor = NULL, lease_id = NULL, lease_expires_at = NULL, updated_at = now()`
		);
		storageRoot = await mkdtemp(path.join(tmpdir(), 'history-cleanup-'));
		storage = new FileStorage({ root: storageRoot });
		history = new HistoryRepository(pool, () => new Date(clockNow));
		cleanup = new CleanupRepository(pool, () => new Date(clockNow));
	});

	afterEach(async () => {
		await cleanupUsers(currentUsers);
		await rm(storageRoot, { force: true, recursive: true });
	});

	afterAll(async () => {
		if (!pool) return;
		await cleanupUsers([...allUsers]);
		await closeDbPool(pool);
	});

	it('applies owner filters to history, details and image objects', async () => {
		const ownerId = await createUser();
		const otherId = await createUser();
		const own = await createJob(ownerId, { imageBytes: 10 });
		const other = await createJob(otherId, { imageBytes: 11 });
		if (!own.imageId || !other.imageId) throw new Error('image fixture missing');

		const page = await history.list({ userId: ownerId });
		expect(page.items.map((job) => job.id)).toEqual([own.jobId]);
		await expect(history.get(other.jobId, ownerId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
		await expect(history.getOwnedImage(other.imageId, ownerId)).rejects.toMatchObject({
			code: 'NOT_FOUND'
		});
		await expect(history.get(own.jobId, ownerId)).resolves.toMatchObject({
			id: own.jobId,
			images: [{ id: own.imageId }],
			prompt: 'draw private lighthouse'
		});
	});

	it('paginates every job when PostgreSQL timestamps differ only by microseconds', async () => {
		const userId = await createUser();
		const newest = await createJob(userId);
		const middle = await createJob(userId);
		const oldest = await createJob(userId);
		for (const [jobId, timestamp] of [
			[newest.jobId, '2026-07-17T12:00:00.123900Z'],
			[middle.jobId, '2026-07-17T12:00:00.123800Z'],
			[oldest.jobId, '2026-07-17T12:00:00.123700Z']
		] as const) {
			await pool.query('UPDATE image_jobs SET created_at = $2, updated_at = $2 WHERE id = $1', [
				jobId,
				timestamp
			]);
		}

		const seen: string[] = [];
		let after: { createdAtCursor: string; id: string } | undefined;
		do {
			const page = await history.list({ after, limit: 1, userId });
			seen.push(...page.items.map((job) => job.id));
			after = page.nextCursor ?? undefined;
		} while (after);

		expect(seen).toEqual([newest.jobId, middle.jobId, oldest.jobId]);
	});

	it('groups ordered jobs into one persistent conversation and deletes it atomically', async () => {
		const userId = await createUser();
		const conversationId = randomUUID();
		const first = await createJob(userId, { conversationId, imageBytes: 10 });
		const second = await createJob(userId, { conversationId, imageBytes: 11 });
		await pool.query(
			`UPDATE image_jobs
			 SET prompt = CASE id WHEN $1 THEN 'first conversation prompt' ELSE 'second prompt' END,
			     created_at = CASE id WHEN $1 THEN $3::timestamptz ELSE $4::timestamptz END,
			     updated_at = CASE id WHEN $1 THEN $3::timestamptz ELSE $4::timestamptz END
			 WHERE id = ANY($2::uuid[])`,
			[
				first.jobId,
				[first.jobId, second.jobId],
				new Date(baseNow.getTime() - 1_000),
				baseNow
			]
		);

		const page = await history.listConversations({ userId });
		expect(page.items).toEqual([
			expect.objectContaining({
				conversationId,
				imageCount: 2,
				jobCount: 2,
				latestJobId: second.jobId,
				prompt: 'first conversation prompt'
			})
		]);
		await expect(history.getConversation(conversationId, userId)).resolves.toMatchObject({
			conversationId,
			jobs: [
				{ id: first.jobId, prompt: 'first conversation prompt' },
				{ id: second.jobId, prompt: 'second prompt' }
			]
		});

		await expect(
			history.requestConversationDelete({
				actorUserId: userId,
				conversationId,
				requestId: 'req_conversation_delete',
				userId
			})
		).resolves.toEqual({ alreadyPending: false, pendingFiles: 2 });
		const hidden = await pool.query<{ hidden_count: string }>(
			`SELECT count(*) FILTER (WHERE hidden_at IS NOT NULL)::text AS hidden_count
			 FROM image_jobs WHERE conversation_id = $1 AND user_id = $2`,
			[conversationId, userId]
		);
		expect(hidden.rows[0]?.hidden_count).toBe('2');
		const audit = await pool.query<{ target_id: string; target_type: string }>(
			`SELECT target_id, target_type FROM audit_logs
			 WHERE request_id = 'req_conversation_delete'`,
			[]
		);
		expect(audit.rows).toEqual([{ target_id: conversationId, target_type: 'conversation' }]);
	});

	it('cancels queued work atomically and only requests cancellation for processing work', async () => {
		const queuedUser = await createUser();
		const queued = await createJob(queuedUser, {
			inputBytes: 25,
			reservationBytes: 100,
			status: 'queued'
		});

		await expect(history.cancel(queued.jobId, queuedUser)).resolves.toEqual({
			kind: 'cancelled',
			status: 'cancelled'
		});
		const queuedState = await pool.query<{
			expires_at: Date;
			reservation_bytes: string;
			reserved_bytes: string;
			status: string;
			temporary_bytes: string;
		}>(
			`SELECT j.status, j.reservation_bytes::text, a.reserved_bytes::text,
			        a.temporary_bytes::text, f.expires_at
			 FROM image_jobs j
			 JOIN storage_accounts a ON a.user_id = j.user_id
			 JOIN job_input_files f ON f.job_id = j.id
			 WHERE j.id = $1`,
			[queued.jobId]
		);
		expect(queuedState.rows[0]).toMatchObject({
			reservation_bytes: '0',
			reserved_bytes: '0',
			status: 'cancelled',
			temporary_bytes: '25'
		});
		expect(queuedState.rows[0]?.expires_at).toEqual(new Date(baseNow.getTime() + 86_400_000));

		const processingUser = await createUser();
		const processing = await createJob(processingUser, {
			reservationBytes: 80,
			status: 'processing'
		});
		if (!processing.workerLeaseId) throw new Error('processing lease fixture missing');
		await expect(history.cancel(processing.jobId, processingUser)).resolves.toEqual({
			kind: 'requested',
			mayBeBilled: true,
			status: 'processing'
		});
		const processingState = await pool.query<{
			cancel_requested_at: Date;
			reservation_bytes: string;
			reserved_bytes: string;
			status: string;
		}>(
			`SELECT j.status, j.cancel_requested_at, j.reservation_bytes::text,
			        a.reserved_bytes::text
			 FROM image_jobs j JOIN storage_accounts a ON a.user_id = j.user_id
			 WHERE j.id = $1`,
			[processing.jobId]
		);
		expect(processingState.rows[0]).toMatchObject({
			reservation_bytes: '80',
			reserved_bytes: '80',
			status: 'processing'
		});
		expect(processingState.rows[0]?.cancel_requested_at).toEqual(baseNow);
		const execution = new ExecutionRepository(pool, { now: () => new Date(clockNow) });
		await expect(
			execution.heartbeat({
				jobId: processing.jobId,
				leaseDurationMs: 120_000,
				leaseId: processing.workerLeaseId
			})
		).resolves.toBe(false);
	});

	it('retries every delete interruption without releasing quota before the file is gone', async () => {
		const userId = await createUser();
		const job = await createJob(userId, { imageBytes: 40, inputBytes: 20 });
		if (!job.imageKey || !job.inputKey) throw new Error('file fixture missing');

		await expect(
			history.requestJobDelete({
				actorUserId: userId,
				jobId: job.jobId,
				requestId: 'req_history_delete',
				userId
			})
		).resolves.toEqual({ alreadyPending: false, pendingFiles: 2 });
		let state = await pool.query<{
			hidden_at: Date;
			params: unknown;
			prompt: string | null;
			result_bytes: string;
			temporary_bytes: string;
		}>(
			`SELECT j.hidden_at, j.prompt, j.params,
			        a.result_bytes::text, a.temporary_bytes::text
			 FROM image_jobs j JOIN storage_accounts a ON a.user_id = j.user_id
			 WHERE j.id = $1`,
			[job.jobId]
		);
		expect(state.rows[0]).toMatchObject({
			params: { output_format: 'png' },
			prompt: 'draw private lighthouse',
			result_bytes: '40',
			temporary_bytes: '20'
		});
		expect(state.rows[0]?.hidden_at).toEqual(baseNow);

		const firstLease = randomUUID();
		const firstClaims = await cleanup.claim({ leaseDurationMs: 2_000, leaseId: firstLease, limit: 10 });
		const resultClaim = firstClaims.find((claim) => claim.kind === 'result');
		const inputClaim = firstClaims.find((claim) => claim.kind === 'input');
		if (!resultClaim || !inputClaim) throw new Error('cleanup claims missing');

		// Physical deletion failed: retain the file and every accounted byte.
		await expect(cleanup.fail(resultClaim, firstLease, 15_000)).resolves.toBe(true);
		await expect(storage.stat(job.imageKey)).resolves.toMatchObject({ sizeBytes: 40 });
		state = await pool.query(
			`SELECT j.hidden_at, j.prompt, j.params,
			        a.result_bytes::text, a.temporary_bytes::text
			 FROM image_jobs j JOIN storage_accounts a ON a.user_id = j.user_id
			 WHERE j.id = $1`,
			[job.jobId]
		);
		expect(state.rows[0]).toMatchObject({ result_bytes: '40', temporary_bytes: '20' });

		// Process interruption after unlink but before DB settlement: quota remains
		// charged until the expired lease is reclaimed.
		await storage.delete(job.inputKey);
		await expect(storage.stat(job.inputKey)).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND' });
		state = await pool.query(
			`SELECT j.hidden_at, j.prompt, j.params,
			        a.result_bytes::text, a.temporary_bytes::text
			 FROM image_jobs j JOIN storage_accounts a ON a.user_id = j.user_id
			 WHERE j.id = $1`,
			[job.jobId]
		);
		expect(state.rows[0]).toMatchObject({ result_bytes: '40', temporary_bytes: '20' });

		clockNow = new Date(baseNow.getTime() + 120_000);
		const secondLease = randomUUID();
		const secondClaims = await cleanup.claim({ leaseDurationMs: 2_000, leaseId: secondLease, limit: 10 });
		const retriedResult = secondClaims.find((claim) => claim.id === resultClaim.id);
		const retriedInput = secondClaims.find((claim) => claim.id === inputClaim.id);
		if (!retriedResult || !retriedInput) throw new Error('expired cleanup claims missing');

		await storage.delete(retriedResult.storageKey);
		await expect(cleanup.complete(retriedResult, secondLease)).resolves.toBe(true);
		state = await pool.query(
			`SELECT j.hidden_at, j.prompt, j.params,
			        a.result_bytes::text, a.temporary_bytes::text
			 FROM image_jobs j JOIN storage_accounts a ON a.user_id = j.user_id
			 WHERE j.id = $1`,
			[job.jobId]
		);
		expect(state.rows[0]).toMatchObject({
			params: { output_format: 'png' },
			prompt: 'draw private lighthouse',
			result_bytes: '0',
			temporary_bytes: '20'
		});

		// ENOENT is success on retry; the final DB settlement releases temporary
		// bytes and only then erases prompt/params for the hidden job.
		await expect(storage.delete(retriedInput.storageKey)).resolves.toBeUndefined();
		await expect(cleanup.complete(retriedInput, secondLease)).resolves.toBe(true);
		state = await pool.query(
			`SELECT j.hidden_at, j.prompt, j.params,
			        a.result_bytes::text, a.temporary_bytes::text
			 FROM image_jobs j JOIN storage_accounts a ON a.user_id = j.user_id
			 WHERE j.id = $1`,
			[job.jobId]
		);
		expect(state.rows[0]).toMatchObject({
			params: null,
			prompt: null,
			result_bytes: '0',
			temporary_bytes: '0'
		});
		const files = await pool.query<{ delete_state: string; storage_key: string | null }>(
			`SELECT delete_state, storage_key FROM generated_images WHERE job_id = $1
			 UNION ALL
			 SELECT delete_state, storage_key FROM job_input_files WHERE job_id = $1`,
			[job.jobId]
		);
		expect(files.rows).toEqual([
			{ delete_state: 'deleted', storage_key: null },
			{ delete_state: 'deleted', storage_key: null }
		]);
		const audit = await pool.query(
			`SELECT actor_user_id, action, target_type, target_id, reason, before, after
			 FROM audit_logs WHERE action = 'job.delete' AND target_id = $1`,
			[job.jobId]
		);
		expect(audit.rows).toEqual([
			{
				action: 'job.delete',
				actor_user_id: userId,
				after: null,
				before: null,
				reason: null,
				target_id: job.jobId,
				target_type: 'job'
			}
		]);
	});

	it('alternates a sustained two-by-two backlog durably across repository instances', async () => {
		const userId = await createUser();
		const expiry = new Date(baseNow.getTime() - 1);
		const firstJob = await createJob(userId, {
			imageBytes: 12,
			imageExpiresAt: expiry,
			inputBytes: 8,
			inputExpiresAt: expiry
		});
		const secondJob = await createJob(userId, {
			imageBytes: 13,
			imageExpiresAt: expiry,
			inputBytes: 9,
			inputExpiresAt: expiry
		});
		await pool.query(
			"UPDATE cleanup_scheduler_turns SET next_kind = 'input' WHERE phase IN ('schedule', 'claim')"
		);

		const scheduled = [];
		for (let index = 0; index < 4; index += 1) {
			scheduled.push(await new CleanupRepository(pool, () => new Date(clockNow)).scheduleDue(1));
		}
		expect(scheduled).toEqual([
			{ inputs: 1, results: 0 },
			{ inputs: 0, results: 1 },
			{ inputs: 1, results: 0 },
			{ inputs: 0, results: 1 }
		]);

		const claims = [];
		for (let index = 0; index < 4; index += 1) {
			const lease = randomUUID();
			const wave = await new CleanupRepository(pool, () => new Date(clockNow)).claim({
				leaseDurationMs: 2_000,
				leaseId: lease,
				limit: 1
			});
			expect(wave).toHaveLength(1);
			claims.push(wave[0]!);
		}
		expect(claims.map((claim) => claim.kind)).toEqual(['input', 'result', 'input', 'result']);
		expect(new Set(claims.map((claim) => claim.id)).size).toBe(4);
		expect(new Set(claims.map((claim) => claim.jobId))).toEqual(
			new Set([firstJob.jobId, secondJob.jobId])
		);
	});

	it('claims maintenance pages exclusively and resumes their persisted cursor after restart', async () => {
		const firstRepository = new CleanupRepository(pool, () => new Date(clockNow));
		const secondRepository = new CleanupRepository(pool, () => new Date(clockNow));
		const firstLease = randomUUID();
		const cursor = `users/${randomUUID()}/${randomUUID()}/${randomUUID()}.png`;
		const first = await firstRepository.claimMaintenanceCursor({
			leaseDurationMs: 2_000,
			leaseId: firstLease,
			stream: 'orphan'
		});
		if (!first) throw new Error('maintenance cursor was not claimed');
		await expect(
			secondRepository.claimMaintenanceCursor({
				leaseDurationMs: 2_000,
				leaseId: randomUUID(),
				stream: 'orphan'
			})
		).resolves.toBeNull();
		await expect(firstRepository.advanceMaintenanceCursor(first, cursor)).resolves.toBe(true);

		const resumed = await new CleanupRepository(pool, () => new Date(clockNow)).claimMaintenanceCursor({
			leaseDurationMs: 2_000,
			leaseId: randomUUID(),
			stream: 'orphan'
		});
		expect(resumed).toMatchObject({ cursor, stream: 'orphan' });
		if (!resumed) throw new Error('persisted maintenance cursor was not resumed');
		await expect(secondRepository.advanceMaintenanceCursor(resumed, null)).resolves.toBe(true);
		const rewound = await firstRepository.claimMaintenanceCursor({
			leaseDurationMs: 2_000,
			leaseId: randomUUID(),
			stream: 'orphan'
		});
		expect(rewound).toMatchObject({ cursor: null, stream: 'orphan' });
		if (rewound) await firstRepository.abandonMaintenanceCursor(rewound);

		const crashed = await firstRepository.claimMaintenanceCursor({
			leaseDurationMs: 1_000,
			leaseId: randomUUID(),
			stream: 'storage_account'
		});
		expect(crashed).not.toBeNull();
		clockNow = new Date(baseNow.getTime() + 1_000);
		const recovered = await new CleanupRepository(pool, () => new Date(clockNow)).claimMaintenanceCursor({
			leaseDurationMs: 1_000,
			leaseId: randomUUID(),
			stream: 'storage_account'
		});
		expect(recovered).toMatchObject({ cursor: null, stream: 'storage_account' });
		if (recovered) await firstRepository.abandonMaintenanceCursor(recovered);
	});

	it('deletes every orphan page across coordinator restarts without duplicate multi-worker claims', async () => {
		const userId = await createUser();
		const job = await createJob(userId);
		const old = new Date(baseNow.getTime() - 2 * 86_400_000);
		for (let index = 0; index < 6; index += 1) {
			const fileId = randomUUID();
			const stored = await storage.put({
				data: Buffer.from([index]),
				extension: 'png',
				fileId,
				jobId: job.jobId,
				userId
			});
			await utimes(path.join(storageRoot, stored.key), old, old);
		}
		clockNow = new Date(baseNow.getTime() + 2 * 86_400_000);
		const coordinator = () =>
			new ImageCleanupCoordinator({
				batchSize: 2,
				leaseDurationMs: 2_000,
				logger: { warn: () => undefined },
				now: () => new Date(clockNow),
				repository: new CleanupRepository(pool, () => new Date(clockNow)),
				storage
			});

		await expect(coordinator().runOnce()).resolves.toMatchObject({ orphansDeleted: 2 });
		const persisted = await pool.query<{ cursor: string | null }>(
			"SELECT cursor FROM cleanup_maintenance_cursors WHERE stream = 'orphan'"
		);
		expect(persisted.rows[0]?.cursor).toEqual(expect.any(String));

		const concurrent = await Promise.all([coordinator().runOnce(), coordinator().runOnce()]);
		expect(concurrent.reduce((total, result) => total + result.orphansDeleted, 0)).toBe(2);
		expect(concurrent.filter((result) => result.orphansExamined > 0)).toHaveLength(1);
		await expect(coordinator().runOnce()).resolves.toMatchObject({ orphansDeleted: 2 });
		const rewound = await pool.query<{ cursor: string | null }>(
			"SELECT cursor FROM cleanup_maintenance_cursors WHERE stream = 'orphan'"
		);
		expect(rewound.rows[0]?.cursor).toBeNull();
		await expect(storage.listObjects({ limit: 100 })).resolves.toMatchObject({ objects: [] });
		await expect(coordinator().runOnce()).resolves.toMatchObject({ orphansDeleted: 0 });
	});

	it('advances and rewinds bounded storage-account UUID pages', async () => {
		const users = await Promise.all([createUser(), createUser(), createUser()]);
		await pool.query(
			`UPDATE storage_accounts
			 SET result_bytes = 99, temporary_bytes = 98, reserved_bytes = 97, over_quota = true
			 WHERE user_id = ANY($1::uuid[])`,
			[users]
		);
		const ordered = [...users].sort();
		const first = await cleanup.reconcileStorageAccountsPage({ limit: 2 });
		expect(first).toMatchObject({ examined: 2, nextAfter: ordered[1] });
		expect(new Set(first.discrepancies.map((item) => item.userId))).toEqual(
			new Set(ordered.slice(0, 2))
		);
		const second = await new CleanupRepository(pool, () => new Date(clockNow)).reconcileStorageAccountsPage({
			after: first.nextAfter,
			limit: 2
		});
		expect(second).toMatchObject({ examined: 1, nextAfter: null });
		expect(second.discrepancies.map((item) => item.userId)).toEqual([ordered[2]]);
		const rewound = await cleanup.reconcileStorageAccountsPage({ after: second.nextAfter, limit: 2 });
		expect(rewound).toMatchObject({ discrepancies: [], examined: 2, nextAfter: ordered[1] });
	});

	it('emits one missing-account audit when two reconcilers start from the same stale candidate', async () => {
		const userId = await createUser();
		await pool.query('DELETE FROM storage_accounts WHERE user_id = $1', [userId]);
		const blocker = await pool.connect();
		try {
			await blocker.query('BEGIN');
			await blocker.query(
				`SELECT pg_advisory_xact_lock(
				   hashtextextended($2 || $1::uuid::text, 0)
				 )`,
				[userId, 'image-job-user:']
			);
			const first = new CleanupRepository(pool, () => new Date(clockNow)).reconcileStorageAccounts(1_000);
			const second = new CleanupRepository(pool, () => new Date(clockNow)).reconcileStorageAccounts(1_000);
			await new Promise((resolve) => setTimeout(resolve, 20));
			await blocker.query('COMMIT');
			const repaired = await Promise.all([first, second]);
			expect(repaired[0].length + repaired[1].length).toBe(1);
		} finally {
			try {
				await blocker.query('ROLLBACK');
			} catch {
				// The committed test transaction is already closed.
			}
			blocker.release();
		}
		const audits = await pool.query<{ count: string }>(
			"SELECT count(*)::text AS count FROM audit_logs WHERE action = 'storage.reconcile' AND target_id = $1",
			[userId]
		);
		expect(audits.rows[0]?.count).toBe('1');
	});

	it('repairs byte counters, over-quota drift and missing storage accounts with audit evidence', async () => {
		const corruptUser = await createUser();
		await createJob(corruptUser, { imageBytes: 40, inputBytes: 20 });
		await pool.query(
			`UPDATE storage_accounts
			 SET result_bytes = 1, temporary_bytes = 2, reserved_bytes = 3, over_quota = true
			 WHERE user_id = $1`,
			[corruptUser]
		);

		const flagUser = await createUser();
		await createJob(flagUser, { imageBytes: 5 });
		await pool.query('UPDATE storage_accounts SET over_quota = true WHERE user_id = $1', [flagUser]);

		const missingUser = await createUser();
		await createJob(missingUser, { imageBytes: 7, inputBytes: 3 });
		await pool.query('DELETE FROM storage_accounts WHERE user_id = $1', [missingUser]);

		const found = await cleanup.findStorageAccountDiscrepancies(10);
		expect(new Set(found.map((item) => item.userId))).toEqual(
			new Set([corruptUser, flagUser, missingUser])
		);
		expect(found.find((item) => item.userId === missingUser)?.accountMissing).toBe(true);
		expect(found.find((item) => item.userId === flagUser)).toMatchObject({
			expectedOverQuota: false,
			recordedOverQuota: true
		});

		const repaired = await cleanup.reconcileStorageAccounts(10);
		expect(new Set(repaired.map((item) => item.userId))).toEqual(
			new Set([corruptUser, flagUser, missingUser])
		);
		await expect(cleanup.findStorageAccountDiscrepancies(10)).resolves.toEqual([]);
		const accounts = await pool.query<{
			over_quota: boolean;
			reserved_bytes: string;
			result_bytes: string;
			temporary_bytes: string;
			user_id: string;
		}>(
			`SELECT user_id, result_bytes::text, temporary_bytes::text,
			        reserved_bytes::text, over_quota
			 FROM storage_accounts WHERE user_id = ANY($1::uuid[])`,
			[[corruptUser, flagUser, missingUser]]
		);
		expect(accounts.rows).toEqual(
			expect.arrayContaining([
				{
					over_quota: false,
					reserved_bytes: '0',
					result_bytes: '40',
					temporary_bytes: '20',
					user_id: corruptUser
				},
				{
					over_quota: false,
					reserved_bytes: '0',
					result_bytes: '5',
					temporary_bytes: '0',
					user_id: flagUser
				},
				{
					over_quota: false,
					reserved_bytes: '0',
					result_bytes: '7',
					temporary_bytes: '3',
					user_id: missingUser
				}
			])
		);
		const audits = await pool.query<{ target_id: string }>(
			"SELECT target_id FROM audit_logs WHERE action = 'storage.reconcile' AND target_id = ANY($1::text[])",
			[[corruptUser, flagUser, missingUser]]
		);
		expect(new Set(audits.rows.map((row) => row.target_id))).toEqual(
			new Set([corruptUser, flagUser, missingUser])
		);
	});

	it('schedules inputs at exactly 24 hours and generated results at their retention expiry', async () => {
		const userId = await createUser();
		const inputExpiry = new Date(baseNow.getTime() + 86_400_000);
		const resultExpiry = new Date(baseNow.getTime() + 2 * 86_400_000);
		const job = await createJob(userId, {
			imageBytes: 12,
			imageExpiresAt: resultExpiry,
			inputBytes: 8,
			inputExpiresAt: inputExpiry
		});

		clockNow = new Date(inputExpiry.getTime() - 1);
		await expect(cleanup.scheduleDue(10)).resolves.toEqual({ inputs: 0, results: 0 });
		clockNow = new Date(inputExpiry);
		await expect(cleanup.scheduleDue(10)).resolves.toEqual({ inputs: 1, results: 0 });
		clockNow = new Date(resultExpiry);
		await expect(cleanup.scheduleDue(10)).resolves.toEqual({ inputs: 0, results: 1 });

		const states = await pool.query<{ delete_state: string; kind: string }>(
			`SELECT delete_state, 'result' AS kind FROM generated_images WHERE job_id = $1
			 UNION ALL
			 SELECT delete_state, 'input' AS kind FROM job_input_files WHERE job_id = $1
			 ORDER BY kind`,
			[job.jobId]
		);
		expect(states.rows).toEqual([
			{ delete_state: 'pending', kind: 'input' },
			{ delete_state: 'pending', kind: 'result' }
		]);
		const audit = await pool.query(
			"SELECT action, target_type, target_id FROM audit_logs WHERE action = 'retention.cleanup' AND target_id = $1",
			[job.imageId]
		);
		expect(audit.rows).toEqual([
			{ action: 'retention.cleanup', target_id: job.imageId, target_type: 'image' }
		]);
	});
});
