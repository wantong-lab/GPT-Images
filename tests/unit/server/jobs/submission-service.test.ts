import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AppError } from '$lib/server/errors';
import { StorageError } from '$lib/server/storage';
import type { ModelCapabilities } from '$lib/server/token/model-capabilities';
import { SubmissionRepositoryError } from '$lib/server/jobs/submission-repository';
import { createSubmissionFingerprint } from '$lib/server/jobs/fingerprint';
import {
	JobSubmissionService,
	type JobSubmissionServiceDependencies,
	type SubmissionLogger,
	type SubmissionMultipartParser
} from '$lib/server/jobs/submission-service';

const userId = '11111111-1111-4111-8111-111111111111';
const existingJobId = '22222222-2222-4222-8222-222222222222';
const conversationId = '55555555-5555-4555-8555-555555555555';
const sourceLeaseId = '44444444-4444-4444-8444-444444444444';
const idempotencyKey = 'aaaaaaaa-1111-4111-a111-111111111111';
const imageBytes = Buffer.from('validated-image-bytes');
const imageSha256 = createHash('sha256').update(imageBytes).digest('hex');
const capabilities: ModelCapabilities = {
	background: ['auto', 'opaque', 'transparent'],
	input_fidelity: ['high', 'low'],
	max_reference_images: 10,
	modes: ['generation', 'edit'],
	moderation: ['auto', 'low'],
	n: { default: 1, max: 10, min: 1 },
	output_compression: { default: 80, max: 100, min: 0, step: 10 },
	output_format: ['jpeg', 'png', 'webp'],
	quality: ['auto', 'high'],
	schema_version: 1,
	size: ['1024x1024'],
	supports_mask: true
};
const rawRequest = {
	background: 'opaque',
	input_fidelity: 'high',
	model: 'gpt-image-1',
	moderation: 'auto',
	n: 2,
	output_compression: 80,
	output_format: 'webp',
	prompt: 'render a product',
	quality: 'high',
	size: '1024x1024',
	token_id: 42
};

function retrySource(status: 'failed' | 'succeeded' | 'uncertain' = 'failed') {
	return {
		conversationId,
		id: existingJobId,
		inputFiles: [
			{
				deleteState: 'active' as const,
				expiresAt: new Date('2026-07-18T10:00:00.000Z'),
				height: 1,
				id: '33333333-3333-4333-8333-333333333333',
				kind: 'reference' as const,
				mimeType: 'image/png',
				originalName: 'reference.png',
				position: 0,
				sha256: Buffer.from(imageSha256, 'hex'),
				sizeBytes: imageBytes.byteLength,
				storageKey: `users/${userId}/${existingJobId}/33333333-3333-4333-8333-333333333333.png`,
				width: 1
			}
		],
		mode: 'edit' as const,
		model: rawRequest.model,
		params: {
			background: rawRequest.background,
			input_fidelity: rawRequest.input_fidelity,
			moderation: rawRequest.moderation,
			output_compression: rawRequest.output_compression,
			output_format: rawRequest.output_format,
			quality: rawRequest.quality,
			size: rawRequest.size
		},
		prompt: rawRequest.prompt,
		requestFingerprint: createSubmissionFingerprint({
			images: [{ sha256: Buffer.from(imageSha256, 'hex') }],
			request: rawRequest as never
		}),
		requestedOutputs: rawRequest.n,
		status,
		tokenId: rawRequest.token_id
	};
}

function queuedJob(id = existingJobId, selectedConversationId = conversationId) {
	return {
		conversationId: selectedConversationId,
		createdAt: new Date('2026-07-17T10:00:00.000Z'),
		id,
		reservationBytes: 104_857_600,
		status: 'queued' as const
	};
}

function createDependencies() {
	const source = retrySource();
	const storage = {
		delete: vi.fn<(key: string) => Promise<void>>().mockResolvedValue(undefined),
		openRead: vi.fn(async () => Readable.from(imageBytes)),
		putImage: vi.fn<JobSubmissionServiceDependencies['storage']['putImage']>(async (options) => ({
			animated: false as const,
			extension: 'png' as const,
			height: 1,
			key: `users/${options.userId}/${options.jobId}/${options.fileId}.png`,
			mimeType: 'image/png' as const,
			sha256: imageSha256,
			sizeBytes: imageBytes.byteLength,
			width: 1
		}))
	};
	const parseMultipart = vi.fn<SubmissionMultipartParser>(async (_request, sink) => {
		const stored = await sink.write({
			data: (async function* () {
				yield imageBytes;
			})(),
			declaredMimeType: 'application/octet-stream',
			kind: 'reference',
			originalName: 'reference.png',
			position: 0
		});
		return {
			images: [
				{
					declaredMimeType: 'application/octet-stream',
					kind: 'reference' as const,
					originalName: 'reference.png',
					position: 0,
					stored
				}
			],
			mask: null,
			request: rawRequest
		};
	});
	return {
		enqueue: vi.fn<(jobId: string) => Promise<void>>().mockResolvedValue(undefined),
		logger: { warn: vi.fn<SubmissionLogger['warn']>() },
		parseMultipart,
		repository: {
			acquireRetrySourceLease: vi.fn().mockResolvedValue({
				kind: 'lease',
				lease: {
					expiresAt: new Date('2026-07-17T10:02:00.000Z'),
					leaseId: sourceLeaseId,
					source
				}
			}),
			findIdempotent: vi.fn().mockResolvedValue({ kind: 'missing' }),
			findRetryIdempotent: vi.fn().mockResolvedValue({ kind: 'missing' }),
			releaseRetrySourceLease: vi.fn().mockResolvedValue(true),
			renewRetrySourceLease: vi.fn().mockResolvedValue(true),
			submit: vi.fn().mockImplementation(async (input: { conversationId: string | null; jobId: string }) => ({
				job: queuedJob(input.jobId, input.conversationId ?? input.jobId),
				kind: 'created' as const
			}))
		},
		storage,
		tokens: {
			listModels: vi.fn().mockResolvedValue([
				{
					capabilities,
					display_name: 'GPT Image',
					id: 'gpt-image-1',
					reservation_bytes_per_output: 52_428_800
				}
			])
		}
	} satisfies JobSubmissionServiceDependencies;
}

function submit(service: JobSubmissionService, selectedConversationId?: string) {
	return service.submit({
		...(selectedConversationId ? { conversationId: selectedConversationId } : {}),
		idempotencyKey,
		identity: { newApiUserId: 7, userId },
		request: new Request('https://images.example.test/api/v1/jobs', { method: 'POST' }),
		requestId: 'req_submission_service'
	});
}

function retry(service: JobSubmissionService) {
	return service.retry({
		idempotencyKey,
		identity: { newApiUserId: 7, userId },
		requestId: 'req_retry_service',
		sourceJobId: existingJobId
	});
}

function regenerate(service: JobSubmissionService) {
	return service.regenerate({
		idempotencyKey,
		identity: { newApiUserId: 7, userId },
		requestId: 'req_regenerate_service',
		sourceJobId: existingJobId
	});
}

let dependencies: ReturnType<typeof createDependencies>;

beforeEach(() => {
	dependencies = createDependencies();
});

describe('JobSubmissionService', () => {
	it('copies a retry source under its file lease and submits a new lineage job', async () => {
		const service = new JobSubmissionService(dependencies);

		const result = await retry(service);

		expect(result.disposition).toBe('created');
		expect(dependencies.repository.findRetryIdempotent).toHaveBeenCalledWith(
			userId,
			idempotencyKey,
			existingJobId,
			'retry'
		);
		expect(dependencies.tokens.listModels).toHaveBeenCalledWith(7, 42);
		expect(dependencies.repository.acquireRetrySourceLease).toHaveBeenCalledWith({
			idempotencyKey,
			leaseDurationMs: 120_000,
			leaseId: expect.any(String),
			sourceCopyPurpose: 'retry',
			sourceJobId: existingJobId,
			userId
		});
		expect(dependencies.storage.openRead).toHaveBeenCalledOnce();
		const submitted = dependencies.repository.submit.mock.calls[0]![0];
		expect(submitted).toMatchObject({
			conversationId,
			idempotencyKey,
			mode: 'edit',
			retryOfJobId: existingJobId,
			retrySourceLeaseId: sourceLeaseId,
			sourceCopyPurpose: 'retry',
			tokenId: 42,
			userId
		});
		expect(submitted.inputFiles).toHaveLength(1);
		expect(submitted.inputFiles[0]?.id).not.toBe(retrySource().inputFiles[0]?.id);
		expect(Buffer.from(submitted.requestFingerprint)).toEqual(
			Buffer.from(retrySource().requestFingerprint)
		);
		expect(dependencies.storage.delete).not.toHaveBeenCalled();
		expect(dependencies.repository.renewRetrySourceLease).toHaveBeenCalledWith({
			leaseDurationMs: 120_000,
			leaseId: sourceLeaseId,
			sourceCopyPurpose: 'retry',
			sourceJobId: existingJobId,
			userId
		});
		expect(dependencies.repository.releaseRetrySourceLease).toHaveBeenCalledWith({
			leaseId: sourceLeaseId,
			sourceCopyPurpose: 'retry',
			sourceJobId: existingJobId,
			userId
		});
		expect(dependencies.enqueue).toHaveBeenCalledWith(result.job.id);
	});

	it('regenerates a succeeded source through the same leased copy pipeline with an explicit purpose', async () => {
		dependencies.repository.acquireRetrySourceLease.mockResolvedValueOnce({
			kind: 'lease',
			lease: {
				expiresAt: new Date('2026-07-17T10:02:00.000Z'),
				leaseId: sourceLeaseId,
				source: retrySource('succeeded')
			}
		});
		const service = new JobSubmissionService(dependencies);

		const result = await regenerate(service);

		expect(result.disposition).toBe('created');
		expect(dependencies.repository.findRetryIdempotent).toHaveBeenCalledWith(
			userId,
			idempotencyKey,
			existingJobId,
			'regenerate'
		);
		expect(dependencies.repository.acquireRetrySourceLease).toHaveBeenCalledWith({
			idempotencyKey,
			leaseDurationMs: 120_000,
			leaseId: expect.any(String),
			sourceCopyPurpose: 'regenerate',
			sourceJobId: existingJobId,
			userId
		});
		expect(dependencies.repository.renewRetrySourceLease).toHaveBeenCalledWith({
			leaseDurationMs: 120_000,
			leaseId: sourceLeaseId,
			sourceCopyPurpose: 'regenerate',
			sourceJobId: existingJobId,
			userId
		});
		expect(dependencies.repository.submit).toHaveBeenCalledWith(
			expect.objectContaining({
				retryOfJobId: existingJobId,
				retrySourceLeaseId: sourceLeaseId,
				sourceCopyPurpose: 'regenerate'
			})
		);
		expect(dependencies.repository.releaseRetrySourceLease).toHaveBeenCalledWith({
			leaseId: sourceLeaseId,
			sourceCopyPurpose: 'regenerate',
			sourceJobId: existingJobId,
			userId
		});
		expect(dependencies.enqueue).toHaveBeenCalledWith(result.job.id);
	});

	it('rejects regeneration of a non-succeeded source before Token or file access', async () => {
		dependencies.repository.acquireRetrySourceLease.mockRejectedValueOnce(
			new SubmissionRepositoryError('RETRY_INVALID_STATE', 'source is not succeeded')
		);
		const service = new JobSubmissionService(dependencies);

		await expect(regenerate(service)).rejects.toMatchObject({
			code: 'INVALID_JOB_STATE',
			status: 409
		});
		expect(dependencies.tokens.listModels).not.toHaveBeenCalled();
		expect(dependencies.storage.openRead).not.toHaveBeenCalled();
		expect(dependencies.repository.submit).not.toHaveBeenCalled();
	});

	it('replays a committed retry without requiring the source inputs or Token service', async () => {
		dependencies.repository.findRetryIdempotent.mockResolvedValue({
			job: queuedJob(),
			kind: 'match'
		});
		dependencies.repository.acquireRetrySourceLease.mockRejectedValue(new Error('source already deleted'));
		dependencies.tokens.listModels.mockRejectedValue(new Error('token offline'));
		const service = new JobSubmissionService(dependencies);

		await expect(retry(service)).resolves.toEqual({ disposition: 'replayed', job: queuedJob() });

		expect(dependencies.repository.acquireRetrySourceLease).not.toHaveBeenCalled();
		expect(dependencies.tokens.listModels).not.toHaveBeenCalled();
		expect(dependencies.storage.openRead).not.toHaveBeenCalled();
		expect(dependencies.repository.acquireRetrySourceLease).not.toHaveBeenCalled();
		expect(dependencies.repository.releaseRetrySourceLease).not.toHaveBeenCalled();
		expect(dependencies.enqueue).toHaveBeenCalledWith(existingJobId);
	});

	it('accepts the authoritative replay found after the per-user preflight lock', async () => {
		dependencies.repository.acquireRetrySourceLease.mockResolvedValue({
			job: queuedJob(),
			kind: 'replay'
		});
		const service = new JobSubmissionService(dependencies);

		await expect(retry(service)).resolves.toEqual({ disposition: 'replayed', job: queuedJob() });

		expect(dependencies.tokens.listModels).not.toHaveBeenCalled();
		expect(dependencies.storage.openRead).not.toHaveBeenCalled();
		expect(dependencies.repository.renewRetrySourceLease).not.toHaveBeenCalled();
		expect(dependencies.repository.releaseRetrySourceLease).not.toHaveBeenCalled();
		expect(dependencies.enqueue).toHaveBeenCalledWith(existingJobId);
	});

	it('maps unavailable retry inputs without copying or submitting', async () => {
		dependencies.repository.acquireRetrySourceLease.mockRejectedValue(
			new SubmissionRepositoryError('RETRY_INPUTS_UNAVAILABLE', 'source expired')
		);
		const service = new JobSubmissionService(dependencies);

		await expect(retry(service)).rejects.toMatchObject({
			code: 'RETRY_INPUTS_UNAVAILABLE',
			status: 409
		});
		expect(dependencies.storage.openRead).not.toHaveBeenCalled();
		expect(dependencies.repository.submit).not.toHaveBeenCalled();
	});

	it('aborts copied inputs when its durable read lease cannot be renewed', async () => {
		dependencies.repository.renewRetrySourceLease.mockResolvedValue(false);
		const service = new JobSubmissionService(dependencies);

		await expect(retry(service)).rejects.toMatchObject({
			code: 'RETRY_INPUTS_UNAVAILABLE',
			status: 409
		});

		expect(dependencies.storage.openRead).toHaveBeenCalledOnce();
		expect(dependencies.storage.delete).toHaveBeenCalledOnce();
		expect(dependencies.repository.submit).not.toHaveBeenCalled();
		expect(dependencies.repository.releaseRetrySourceLease).toHaveBeenCalledOnce();
	});

	it('maps the durable per-user copy limit without starting local file I/O', async () => {
		dependencies.repository.acquireRetrySourceLease.mockRejectedValue(
			new SubmissionRepositoryError('RETRY_COPY_BUSY', 'another copy is active', {
				details: { limit: 1, scope: 'user' }
			})
		);
		const service = new JobSubmissionService(dependencies);

		await expect(retry(service)).rejects.toMatchObject({
			code: 'QUEUE_LIMIT_REACHED',
			details: { limit: 1, scope: 'user' },
			status: 429
		});

		expect(dependencies.storage.openRead).not.toHaveBeenCalled();
		expect(dependencies.storage.putImage).not.toHaveBeenCalled();
		expect(dependencies.tokens.listModels).not.toHaveBeenCalled();
		expect(dependencies.repository.submit).not.toHaveBeenCalled();
		expect(dependencies.repository.releaseRetrySourceLease).not.toHaveBeenCalled();
	});

	it.each([
		{
			code: 'INTEGRATION_UNAVAILABLE' as const,
			details: {},
			expectedCode: 'INTEGRATION_UNAVAILABLE',
			status: 503
		},
		{
			code: 'SERVICE_PAUSED' as const,
			details: {},
			expectedCode: 'SERVICE_PAUSED',
			status: 503
		},
		{
			code: 'QUEUE_LIMIT_REACHED' as const,
			details: { limit: 3, scope: 'queued' },
			expectedCode: 'QUEUE_LIMIT_REACHED',
			status: 429
		},
		{
			code: 'QUOTA_EXCEEDED' as const,
			details: { quota_bytes: 10, required_bytes: 11 },
			expectedCode: 'QUOTA_EXCEEDED',
			status: 409
		}
	])('runs $code retry preflight before Token and local image I/O', async (testCase) => {
		dependencies.repository.acquireRetrySourceLease.mockRejectedValue(
			new SubmissionRepositoryError(testCase.code, 'preflight rejected', {
				details: { ...testCase.details } as Record<string, number | string>
			})
		);
		const service = new JobSubmissionService(dependencies);

		await expect(retry(service)).rejects.toMatchObject({
			code: testCase.expectedCode,
			status: testCase.status
		});

		expect(dependencies.tokens.listModels).not.toHaveBeenCalled();
		expect(dependencies.storage.openRead).not.toHaveBeenCalled();
		expect(dependencies.storage.putImage).not.toHaveBeenCalled();
		expect(dependencies.repository.submit).not.toHaveBeenCalled();
	});

	it('retains copied retry inputs when the submission COMMIT outcome is unknown', async () => {
		dependencies.repository.submit.mockRejectedValue(
			new SubmissionRepositoryError('COMMIT_OUTCOME_UNKNOWN', 'commit unknown', {
				stagedFileDisposition: 'retain'
			})
		);
		const service = new JobSubmissionService(dependencies);

		await expect(retry(service)).rejects.toMatchObject({
			code: 'SUBMISSION_OUTCOME_UNKNOWN',
			status: 503
		});
		expect(dependencies.storage.openRead).toHaveBeenCalledOnce();
		expect(dependencies.storage.delete).not.toHaveBeenCalled();
	});

	it('persists validated metadata, reserves through PostgreSQL, then enqueues only the job ID', async () => {
		const service = new JobSubmissionService(dependencies);

		const result = await submit(service);

		expect(result.disposition).toBe('created');
		expect(dependencies.tokens.listModels).toHaveBeenCalledWith(7, 42);
		expect(dependencies.repository.submit).toHaveBeenCalledWith(
			expect.objectContaining({
				expectedModelCapabilities: capabilities,
				idempotencyKey,
				mode: 'edit',
				model: 'gpt-image-1',
				params: {
					background: 'opaque',
					input_fidelity: 'high',
					moderation: 'auto',
					output_compression: 80,
					output_format: 'webp',
					quality: 'high',
					size: '1024x1024'
				},
				prompt: 'render a product',
				requestedOutputs: 2,
				tokenId: 42,
				userId
			})
		);
		const repositoryInput = dependencies.repository.submit.mock.calls[0]![0];
		expect(repositoryInput.conversationId).toBeNull();
		expect(repositoryInput.inputFiles).toEqual([
			expect.objectContaining({
				height: 1,
				kind: 'reference',
				mimeType: 'image/png',
				originalName: 'reference.png',
				position: 0,
				sha256: Buffer.from(imageSha256, 'hex'),
				sizeBytes: imageBytes.byteLength,
				width: 1
			})
		]);
		expect(repositoryInput.requestFingerprint).toHaveLength(32);
		expect(dependencies.enqueue).toHaveBeenCalledWith(result.job.id);
		expect(dependencies.storage.delete).not.toHaveBeenCalled();
	});

	it('keeps a caller-provided conversation ID on a continued creation', async () => {
		const service = new JobSubmissionService(dependencies);

		await submit(service, conversationId);

		expect(dependencies.repository.findIdempotent).toHaveBeenCalledWith(
			userId,
			idempotencyKey,
			expect.any(Uint8Array),
			conversationId
		);
		expect(dependencies.repository.submit).toHaveBeenCalledWith(
			expect.objectContaining({ conversationId })
		);
	});

	it('returns an idempotent replay before Token/policy checks and removes duplicate uploaded files', async () => {
		dependencies.repository.findIdempotent.mockResolvedValue({ kind: 'match', job: queuedJob() });
		dependencies.tokens.listModels.mockRejectedValue(new Error('token service offline'));
		const service = new JobSubmissionService(dependencies);

		await expect(submit(service)).resolves.toEqual({
			disposition: 'replayed',
			job: queuedJob()
		});
		expect(dependencies.tokens.listModels).not.toHaveBeenCalled();
		expect(dependencies.repository.submit).not.toHaveBeenCalled();
		expect(dependencies.storage.delete).toHaveBeenCalledOnce();
		expect(dependencies.enqueue).toHaveBeenCalledWith(existingJobId);
	});

	it('rejects an idempotency conflict and removes the new files', async () => {
		dependencies.repository.findIdempotent.mockResolvedValue({ kind: 'conflict' });
		const service = new JobSubmissionService(dependencies);

		await expect(submit(service)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', status: 409 });
		expect(dependencies.storage.delete).toHaveBeenCalledOnce();
		expect(dependencies.tokens.listModels).not.toHaveBeenCalled();
	});

	it('rejects a model outside the Token intersection and removes input files', async () => {
		dependencies.tokens.listModels.mockResolvedValue([]);
		const service = new JobSubmissionService(dependencies);

		await expect(submit(service)).rejects.toMatchObject({ code: 'MODEL_NOT_ALLOWED', status: 422 });
		expect(dependencies.repository.submit).not.toHaveBeenCalled();
		expect(dependencies.storage.delete).toHaveBeenCalledOnce();
	});

	it('maps quota rejection with safe details and removes input files', async () => {
		dependencies.repository.submit.mockRejectedValue(
			new SubmissionRepositoryError('QUOTA_EXCEEDED', 'database path canary', {
				details: {
					quota_bytes: 100,
					required_bytes: 101,
					reserved_bytes: 0,
					temporary_bytes: 1,
					used_bytes: 0
				}
			})
		);
		const service = new JobSubmissionService(dependencies);

		await expect(submit(service)).rejects.toMatchObject({
			code: 'QUOTA_EXCEEDED',
			details: { quota_bytes: 100, required_bytes: 101 },
			status: 409
		});
		expect(dependencies.storage.delete).toHaveBeenCalledOnce();
	});

	it('maps the current global output limit to a stable n parameter error', async () => {
		dependencies.repository.submit.mockRejectedValue(
			new SubmissionRepositoryError('OUTPUT_LIMIT_EXCEEDED', 'policy detail canary', {
				details: { limit: 1 }
			})
		);
		const service = new JobSubmissionService(dependencies);

		await expect(submit(service)).rejects.toMatchObject({
			code: 'INVALID_PARAMETER_COMBINATION',
			details: { fields: ['n'] },
			status: 422
		});
		expect(dependencies.storage.delete).toHaveBeenCalledOnce();
	});

	it('retains files when the PostgreSQL COMMIT outcome cannot be resolved', async () => {
		dependencies.repository.submit.mockRejectedValue(
			new SubmissionRepositoryError('COMMIT_OUTCOME_UNKNOWN', 'commit password canary', {
				stagedFileDisposition: 'retain'
			})
		);
		const service = new JobSubmissionService(dependencies);

		await expect(submit(service)).rejects.toMatchObject({
			code: 'SUBMISSION_OUTCOME_UNKNOWN',
			status: 503
		});
		expect(dependencies.storage.delete).not.toHaveBeenCalled();
	});

	it('keeps the durable queued job accepted when Redis delivery fails', async () => {
		dependencies.enqueue.mockRejectedValue(new Error('redis://:queue-password@redis:6379'));
		const service = new JobSubmissionService(dependencies);

		await expect(submit(service)).resolves.toMatchObject({ disposition: 'created' });
		expect(dependencies.storage.delete).not.toHaveBeenCalled();
		expect(dependencies.logger.warn).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'job.enqueue_deferred', job_id: expect.any(String) }),
			'Image job enqueue deferred to reconciliation'
		);
		expect(JSON.stringify(dependencies.logger.warn.mock.calls)).not.toContain('queue-password');
	});

	it('maps invalid image storage errors without exposing storage details', async () => {
		dependencies.storage.putImage.mockRejectedValue(
			new StorageError('STORAGE_INVALID_IMAGE', '/data/images/private-path')
		);
		const service = new JobSubmissionService(dependencies);

		await expect(submit(service)).rejects.toMatchObject({ code: 'INVALID_IMAGE', status: 400 });
		expect(dependencies.repository.findIdempotent).not.toHaveBeenCalled();
	});

	it('preserves a stable upload limit error raised while the storage sink consumes multipart data', async () => {
		dependencies.parseMultipart.mockImplementation(async (_request, sink) => {
			await sink.write({
				data: (async function* () {
					yield new Uint8Array();
					throw new AppError('UPLOAD_TOO_LARGE', 'untrusted detail', 413, { max_bytes: 10 });
				})(),
				declaredMimeType: 'image/png',
				kind: 'reference',
				originalName: 'reference.png',
				position: 0
			});
			throw new Error('unreachable');
		});
		dependencies.storage.putImage.mockImplementation(
			async (options: Parameters<JobSubmissionServiceDependencies['storage']['putImage']>[0]) => {
				for await (const chunk of options.data) {
					// Consume the parser-provided stream exactly as FileStorage does.
					void chunk;
				}
				throw new Error('unreachable');
			}
		);
		const service = new JobSubmissionService(dependencies);

		await expect(submit(service)).rejects.toMatchObject({
			code: 'UPLOAD_TOO_LARGE',
			details: { max_bytes: 10 },
			status: 413
		});
	});

	it('maps malformed request JSON and cleans already persisted files', async () => {
		dependencies.parseMultipart.mockImplementation(async (_request, sink) => ({
			images: [
				{
					declaredMimeType: 'image/png',
					kind: 'reference' as const,
					originalName: 'reference.png',
					position: 0,
					stored: await sink.write({
						data: (async function* () { yield imageBytes; })(),
						declaredMimeType: 'image/png',
						kind: 'reference',
						originalName: 'reference.png',
						position: 0
					})
				}
			],
			mask: null,
			request: { ...rawRequest, unexpected: true }
		}));
		const service = new JobSubmissionService(dependencies);

		await expect(submit(service)).rejects.toMatchObject({ code: 'INVALID_REQUEST', status: 400 });
		expect(dependencies.storage.delete).toHaveBeenCalledOnce();
	});

	it('replaces a credential-shaped original filename before PostgreSQL persistence', async () => {
		const rawFilename = 'sk-canary-raw-key-1234567890.png';
		dependencies.parseMultipart.mockImplementation(async (_request, sink) => {
			const stored = await sink.write({
				data: (async function* () {
					yield imageBytes;
				})(),
				declaredMimeType: 'image/png',
				kind: 'reference',
				originalName: rawFilename,
				position: 0
			});
			return {
				images: [
					{
						declaredMimeType: 'image/png',
						kind: 'reference',
						originalName: rawFilename,
						position: 0,
						stored
					}
				],
				mask: null,
				request: rawRequest
			};
		});
		const service = new JobSubmissionService(dependencies);

		await submit(service);

		const repositoryInput = dependencies.repository.submit.mock.calls[0]![0];
		expect(repositoryInput.inputFiles[0].originalName).toBe('reference-1.png');
		expect(JSON.stringify(repositoryInput)).not.toContain('sk-canary-raw-key');
	});
});
