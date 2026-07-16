import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import sharp from 'sharp';

import { closeDbPool, createDbPool, runMigrations } from '$lib/server/db';
import { SubmissionRepository } from '$lib/server/jobs/submission-repository';
import {
	JobSubmissionService,
	type JobSubmissionServiceDependencies,
	type SubmissionLogger
} from '$lib/server/jobs/submission-service';
import { FileStorage } from '$lib/server/storage';
import type { ModelCapabilities } from '$lib/server/token/model-capabilities';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const MODEL_ID = `submission-service-${randomUUID()}`;
const RESERVATION_BYTES = 4096;
const MODEL_CAPABILITIES: ModelCapabilities = {
	input_fidelity: ['high', 'low'],
	max_reference_images: 10,
	modes: ['generation', 'edit'],
	n: { default: 1, max: 10, min: 1 },
	output_format: ['png'],
	quality: ['auto'],
	schema_version: 1,
	size: ['1024x1024'],
	supports_mask: true
};

interface TestIdentity {
	newApiUserId: number;
	userId: string;
}

interface ServiceFixture {
	enqueue: ReturnType<typeof vi.fn<(jobId: string) => Promise<void>>>;
	logger: { warn: ReturnType<typeof vi.fn<SubmissionLogger['warn']>> };
	service: JobSubmissionService;
}

let externalUserId = Date.now() * 1000;

function nextExternalUserId(): number {
	externalUserId += 1;
	return externalUserId;
}

function requestPayload(prompt: string): Record<string, unknown> {
	return {
		model: MODEL_ID,
		n: 1,
		output_format: 'png',
		prompt,
		quality: 'auto',
		size: '1024x1024',
		token_id: 42
	};
}

function ownedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
	copy.set(bytes);
	return copy.buffer;
}

function multipartRequest(
	prompt: string,
	options: {
		mask?: Uint8Array;
		referenceNames?: readonly string[];
		references?: readonly Uint8Array[];
	} = {}
): Request {
	const form = new FormData();
	form.append('request', JSON.stringify(requestPayload(prompt)));
	for (const [index, bytes] of (options.references ?? []).entries()) {
		form.append(
			'images',
			new Blob([ownedArrayBuffer(bytes)], { type: 'image/png' }),
			options.referenceNames?.[index] ?? `reference-${index}.png`
		);
	}
	if (options.mask) {
		form.append('mask', new Blob([ownedArrayBuffer(options.mask)], { type: 'image/png' }), 'mask.png');
	}
	return new Request('https://images.example.test/api/v1/jobs', { body: form, method: 'POST' });
}

async function storedFiles(root: string): Promise<string[]> {
	const files: string[] = [];
	const walk = async (directory: string): Promise<void> => {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const absolute = path.join(directory, entry.name);
			if (entry.isDirectory()) await walk(absolute);
			else if (entry.isFile()) files.push(path.relative(root, absolute));
		}
	};
	await walk(root);
	return files.sort();
}

describe('job submission service real chain', () => {
	it('requires TEST_DATABASE_URL; submission service integration never silently skips', () => {
		if (!testDatabaseUrl) {
			throw new Error(
				'TEST_DATABASE_URL is required for submission service integration tests (start a fresh independent image PostgreSQL service first)'
			);
		}
	});

	if (!testDatabaseUrl) return;

	let pool: Pool;
	let repository: SubmissionRepository;
	let storage: FileStorage;
	let storageRoot: string;
	let adminId: string;
	let originalGenerationPaused: unknown;
	let png: Buffer;
	let jpeg: Buffer;
	let testUsers: string[];

	async function createUser(): Promise<TestIdentity> {
		const userId = randomUUID();
		const newApiUserId = nextExternalUserId();
		await pool.query(
			`INSERT INTO user_profiles
			 (id, new_api_user_id, username, role, status, last_verified_at)
			 VALUES ($1, $2, $3, 1, 1, now())`,
			[userId, newApiUserId, `submission-service-${userId}`]
		);
		await pool.query('INSERT INTO storage_accounts (user_id) VALUES ($1)', [userId]);
		testUsers.push(userId);
		return { newApiUserId, userId };
	}

	function createService(enqueueFailure?: Error): ServiceFixture {
		const enqueue = vi.fn<(jobId: string) => Promise<void>>();
		if (enqueueFailure) enqueue.mockRejectedValue(enqueueFailure);
		else enqueue.mockResolvedValue(undefined);
		const logger = { warn: vi.fn<SubmissionLogger['warn']>() };
		const listModels = vi.fn().mockResolvedValue([
			{
				capabilities: MODEL_CAPABILITIES,
				display_name: 'Submission service model',
				id: MODEL_ID,
				reservation_bytes_per_output: RESERVATION_BYTES
			}
		]);
		const dependencies = {
			enqueue,
			logger,
			repository,
			storage,
			tokens: { listModels }
		} satisfies JobSubmissionServiceDependencies;
		return { enqueue, logger, service: new JobSubmissionService(dependencies) };
	}

	async function submit(
		service: JobSubmissionService,
		identity: TestIdentity,
		options: {
			idempotencyKey?: string;
			mask?: Uint8Array;
			prompt?: string;
			referenceNames?: readonly string[];
			references?: readonly Uint8Array[];
		} = {}
	) {
		return service.submit({
			idempotencyKey: options.idempotencyKey ?? randomUUID(),
			identity,
			request: multipartRequest(options.prompt ?? 'integration prompt', options),
			requestId: `req_${randomUUID()}`
		});
	}

	async function persistedState(userId: string) {
		const jobs = await pool.query<{
			id: string;
			mode: string;
			prompt: string;
			reservation_bytes: string;
			status: string;
		}>(
			`SELECT id, mode, prompt, reservation_bytes::text, status
			 FROM image_jobs WHERE user_id = $1 ORDER BY created_at, id`,
			[userId]
		);
		const inputs = await pool.query<{
			kind: string;
			mime_type: string;
			position: number;
			size_bytes: string;
			storage_key: string;
		}>(
			`SELECT kind, position, storage_key, mime_type, size_bytes::text
			 FROM job_input_files WHERE user_id = $1 ORDER BY kind, position`,
			[userId]
		);
		const account = await pool.query<{
			reserved_bytes: string;
			result_bytes: string;
			temporary_bytes: string;
		}>(
			`SELECT result_bytes::text, temporary_bytes::text, reserved_bytes::text
			 FROM storage_accounts WHERE user_id = $1`,
			[userId]
		);
		return { account: account.rows[0], inputs: inputs.rows, jobs: jobs.rows };
	}

	async function expectZeroSideEffects(identity: TestIdentity): Promise<void> {
		const state = await persistedState(identity.userId);
		expect(state.jobs).toEqual([]);
		expect(state.inputs).toEqual([]);
		expect(state.account).toEqual({
			reserved_bytes: '0',
			result_bytes: '0',
			temporary_bytes: '0'
		});
		expect(await storedFiles(storageRoot)).toEqual([]);
	}

	beforeAll(async () => {
		pool = createDbPool(testDatabaseUrl, { max: 6 });
		await runMigrations(pool, { migrationsDir: 'migrations' });
		const setting = await pool.query<{ value: unknown }>(
			"SELECT value FROM app_settings WHERE key = 'generation_service_paused'"
		);
		originalGenerationPaused = setting.rows[0]?.value;
		adminId = randomUUID();
		await pool.query(
			`INSERT INTO user_profiles
			 (id, new_api_user_id, username, role, status, last_verified_at)
			 VALUES ($1, $2, 'submission-service-admin', 100, 1, now())`,
			[adminId, nextExternalUserId()]
		);
		await pool.query(
			`INSERT INTO model_capabilities
			 (model_id, enabled, display_name, capabilities, reservation_bytes_per_output, updated_by)
			 VALUES ($1, true, 'Submission service model', $2::jsonb, $3, $4)`,
			[MODEL_ID, JSON.stringify(MODEL_CAPABILITIES), RESERVATION_BYTES, adminId]
		);
		png = await sharp({
			create: { background: { alpha: 1, b: 40, g: 30, r: 20 }, channels: 4, height: 2, width: 2 }
		})
			.png()
			.toBuffer();
		jpeg = await sharp(png).jpeg().toBuffer();
		repository = new SubmissionRepository(pool);
	});

	beforeEach(async () => {
		testUsers = [];
		storageRoot = await mkdtemp(path.join(tmpdir(), 'submission-service-storage-'));
		await chmod(storageRoot, 0o700);
		storage = new FileStorage({ root: storageRoot });
		await pool.query(
			"UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'generation_service_paused'"
		);
	});

	afterEach(async () => {
		if (testUsers.length > 0) {
			await pool.query('DELETE FROM job_input_files WHERE user_id = ANY($1::uuid[])', [testUsers]);
			await pool.query('DELETE FROM image_jobs WHERE user_id = ANY($1::uuid[])', [testUsers]);
			await pool.query('DELETE FROM user_storage_quotas WHERE user_id = ANY($1::uuid[])', [testUsers]);
			await pool.query('DELETE FROM storage_accounts WHERE user_id = ANY($1::uuid[])', [testUsers]);
			await pool.query('DELETE FROM user_profiles WHERE id = ANY($1::uuid[])', [testUsers]);
		}
		await rm(storageRoot, { force: true, recursive: true });
	});

	afterAll(async () => {
		if (!pool) return;
		await pool.query('DELETE FROM model_capabilities WHERE model_id = $1', [MODEL_ID]);
		await pool.query('UPDATE app_settings SET value = $1::jsonb WHERE key = $2', [
			JSON.stringify(originalGenerationPaused),
			'generation_service_paused'
		]);
		await pool.query('DELETE FROM user_profiles WHERE id = $1', [adminId]);
		await closeDbPool(pool);
	});

	it('creates an edit job, input rows, files and account counters from real PNG multipart data', async () => {
		const identity = await createUser();
		const fixture = createService();

		const result = await submit(fixture.service, identity, { mask: png, references: [png] });

		expect(result).toMatchObject({ disposition: 'created', job: { status: 'queued' } });
		const state = await persistedState(identity.userId);
		expect(state.jobs).toEqual([
			expect.objectContaining({
				id: result.job.id,
				mode: 'edit',
				reservation_bytes: String(RESERVATION_BYTES),
				status: 'queued'
			})
		]);
		expect(state.inputs).toEqual([
			expect.objectContaining({ kind: 'mask', mime_type: 'image/png', position: 0 }),
			expect.objectContaining({ kind: 'reference', mime_type: 'image/png', position: 0 })
		]);
		expect(state.account).toEqual({
			reserved_bytes: String(RESERVATION_BYTES),
			result_bytes: '0',
			temporary_bytes: String(png.byteLength * 2)
		});
		expect(await storedFiles(storageRoot)).toHaveLength(2);
		expect(fixture.enqueue).toHaveBeenCalledWith(result.job.id);
	});

	it('replays the same key and request without double rows or counters and removes duplicate files', async () => {
		const identity = await createUser();
		const fixture = createService();
		const idempotencyKey = randomUUID();
		const options = { idempotencyKey, mask: png, references: [png] };
		const created = await submit(fixture.service, identity, options);
		const filesBeforeReplay = await storedFiles(storageRoot);

		const replayed = await submit(fixture.service, identity, options);

		expect(replayed).toMatchObject({ disposition: 'replayed', job: { id: created.job.id } });
		const state = await persistedState(identity.userId);
		expect(state.jobs).toHaveLength(1);
		expect(state.inputs).toHaveLength(2);
		expect(state.account).toEqual({
			reserved_bytes: String(RESERVATION_BYTES),
			result_bytes: '0',
			temporary_bytes: String(png.byteLength * 2)
		});
		expect(await storedFiles(storageRoot)).toEqual(filesBeforeReplay);
		expect(fixture.enqueue.mock.calls.map(([jobId]) => jobId)).toEqual([created.job.id, created.job.id]);
	});

	it('rejects a changed prompt for the same key without an orphan final file', async () => {
		const identity = await createUser();
		const fixture = createService();
		const idempotencyKey = randomUUID();
		await submit(fixture.service, identity, {
			idempotencyKey,
			prompt: 'first prompt',
			references: [png]
		});
		const filesBeforeConflict = await storedFiles(storageRoot);

		await expect(
			submit(fixture.service, identity, {
				idempotencyKey,
				prompt: 'changed prompt',
				references: [png]
			})
		).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
		const state = await persistedState(identity.userId);
		expect(state.jobs).toHaveLength(1);
		expect(state.inputs).toHaveLength(1);
		expect(state.account).toEqual({
			reserved_bytes: String(RESERVATION_BYTES),
			result_bytes: '0',
			temporary_bytes: String(png.byteLength)
		});
		expect(await storedFiles(storageRoot)).toEqual(filesBeforeConflict);
		expect(fixture.enqueue).toHaveBeenCalledTimes(1);
	});

	it('replaces a credential-shaped filename before writing input metadata to PostgreSQL', async () => {
		const identity = await createUser();
		const fixture = createService();
		const canary = 'sk-canary-raw-key-1234567890.png';

		await submit(fixture.service, identity, {
			referenceNames: [canary],
			references: [png]
		});

		const names = await pool.query<{ original_name: string }>(
			'SELECT original_name FROM job_input_files WHERE user_id = $1',
			[identity.userId]
		);
		expect(names.rows).toEqual([{ original_name: 'reference-1.png' }]);
		expect(JSON.stringify(names.rows)).not.toContain('sk-canary-raw-key');
	});

	it('rejects a credential-shaped prompt before PostgreSQL, quota, file or queue side effects', async () => {
		const identity = await createUser();
		const fixture = createService();
		const canary = 'sk-canary-raw-key-1234567890';

		await expect(
			submit(fixture.service, identity, {
				prompt: `render ${canary} as visible text`,
				references: [png]
			})
		).rejects.toMatchObject({ code: 'INVALID_REQUEST', status: 400 });
		await expectZeroSideEffects(identity);
		expect(fixture.enqueue).not.toHaveBeenCalled();
		expect(JSON.stringify(fixture.logger.warn.mock.calls)).not.toContain(canary);
	});

	it.each([
		{
			code: 'INVALID_IMAGE',
			name: 'forged image/png bytes',
			options: { references: [Buffer.from('not an image')] }
		},
		{
			code: 'INVALID_IMAGE',
			name: 'a JPEG mask',
			options: { mask: () => jpeg, references: [() => png] }
		},
		{
			code: 'INVALID_PARAMETER_COMBINATION',
			name: 'a mask without a reference',
			options: { mask: () => png }
		}
	])('rejects $name with zero database, file, quota and enqueue side effects', async (testCase) => {
		const identity = await createUser();
		const fixture = createService();
		const references = testCase.options.references?.map((value) =>
			typeof value === 'function' ? value() : value
		);
		const mask = typeof testCase.options.mask === 'function' ? testCase.options.mask() : testCase.options.mask;

		await expect(
			submit(fixture.service, identity, { mask, references })
		).rejects.toMatchObject({ code: testCase.code });
		await expectZeroSideEffects(identity);
		expect(fixture.enqueue).not.toHaveBeenCalled();
	});

	it('keeps a committed queued job accepted when enqueue throws', async () => {
		const identity = await createUser();
		const fixture = createService(new Error('redis enqueue canary'));

		const result = await submit(fixture.service, identity);

		expect(result).toMatchObject({ disposition: 'created', job: { status: 'queued' } });
		const state = await persistedState(identity.userId);
		expect(state.jobs).toEqual([
			expect.objectContaining({ id: result.job.id, mode: 'generation', status: 'queued' })
		]);
		expect(state.inputs).toEqual([]);
		expect(state.account).toEqual({
			reserved_bytes: String(RESERVATION_BYTES),
			result_bytes: '0',
			temporary_bytes: '0'
		});
		expect(fixture.logger.warn).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'job.enqueue_deferred', job_id: result.job.id }),
			'Image job enqueue deferred to reconciliation'
		);
		expect(await storedFiles(storageRoot)).toEqual([]);
	});
});
