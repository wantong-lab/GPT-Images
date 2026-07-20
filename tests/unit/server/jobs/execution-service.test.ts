import { Readable } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import {
	ImageExecutionService,
	type ExecutionServiceDependencies
} from '$lib/server/jobs/execution-service';
import {
	ExecutionRepositoryError,
	type MarkDispatchedResult,
	type StartAttemptResult,
	type SettlementResult
} from '$lib/server/jobs/execution-repository';
import { ImageRelayError } from '$lib/server/new-api/image-client';
import {
	NewApiWorkerTokenIpRejectedError,
	NewApiWorkerTokenRejectedError
} from '$lib/server/new-api/worker-client';

const jobId = '11111111-1111-4111-8111-111111111111';
const leaseId = '22222222-2222-4222-8222-222222222222';
const userId = '33333333-3333-4333-8333-333333333333';

function claimedJob() {
	return {
		attemptCount: 0,
		availabilityEpoch: 7,
		id: jobId,
		inputs: [],
		integrationRevision: 3,
		leaseExpiresAt: new Date(Date.now() + 120_000),
		leaseId,
		mode: 'generation' as const,
		model: 'gpt-image-1',
		newApiInternalUrl: 'http://new-api:3000',
		newApiUserId: 42,
		params: { output_format: 'png' },
		prompt: 'draw a lighthouse',
		requestedOutputs: 1,
		reservationBytes: 100,
		status: 'processing' as const,
		tokenId: 7,
		userId
	};
}

function dependencies(overrides: Partial<ExecutionServiceDependencies> = {}) {
	const repository = {
		claim: vi.fn(async () => ({ job: claimedJob(), kind: 'claimed' as const, leaseId })),
		heartbeat: vi.fn(async () => true),
		markDispatched: vi.fn(async (): Promise<MarkDispatchedResult> => ({ kind: 'dispatched' })),
		retryNotForwarded: vi.fn(async (input) => ({
			attempt: {
				id: input.nextAttempt.attemptId,
				number: 2,
				requestId: input.nextAttempt.requestId
			},
			kind: 'retried' as const
		})),
		settle: vi.fn(
			async (input): Promise<SettlementResult> => ({ kind: 'settled', status: input.status })
		),
		settleNotForwarded: vi.fn(
			async (): Promise<SettlementResult> => ({ kind: 'settled', status: 'failed' })
		),
		startAttempt: vi.fn(
			async (input): Promise<StartAttemptResult> => ({
				attemptNumber: 1,
				id: input.attemptId,
				kind: 'started',
				requestId: input.requestId
			})
		)
		};
		const imageClient = {
			generate: vi.fn(async (input, consume, beforeDispatch) => {
				await beforeDispatch();
				await consume({ base64: Buffer.from('result').toString('base64'), kind: 'base64' as const }, 0);
				return { outputCount: 1, requestId: input.requestId };
			}),
		materialize: vi.fn(async () => Buffer.from('result'))
	};
	const workerClient = {
		withTokenKey: vi.fn(async (_input, consume) => consume('sk-worker-secret-1234567890'))
	};
	const storage = {
		delete: vi.fn(async () => undefined),
		openRead: vi.fn(async () => Readable.from([])),
		putImage: vi.fn(async ({ fileId }) => ({
			animated: false as const,
			extension: 'png' as const,
			height: 2,
			key: `users/${userId}/${jobId}/${fileId}.png`,
			mimeType: 'image/png' as const,
			sha256: '11'.repeat(32),
			sizeBytes: 6,
			width: 2
		}))
	};
	return {
		dependencies: {
			imageClient,
			logger: { warn: vi.fn() },
			repository,
			sleep: vi.fn(async () => undefined),
			storage,
			workerClientFor: vi.fn(() => workerClient),
			...overrides
		} as unknown as ExecutionServiceDependencies,
		imageClient,
		repository,
		storage,
		workerClient
	};
}

describe('ImageExecutionService', () => {
	it('claims, dispatches and atomically settles a validated generated image', async () => {
		const fixture = dependencies();
		const service = new ImageExecutionService(fixture.dependencies, {
				heartbeatIntervalMs: 30_000,
			leaseId: () => leaseId
		});

		await expect(service.execute(jobId)).resolves.toEqual({ kind: 'completed', status: 'succeeded' });
		expect(fixture.repository.startAttempt).toHaveBeenCalledWith(
			expect.objectContaining({ availabilityEpoch: 7, integrationRevision: 3, jobId })
		);
		expect(fixture.repository.markDispatched).toHaveBeenCalledTimes(1);
		expect(fixture.imageClient.generate).toHaveBeenCalledWith(
			expect.objectContaining({
				attemptId: expect.any(String),
				baseUrl: 'http://new-api:3000',
				jobId,
				requestId: expect.stringMatching(/^img_/)
				}),
				expect.any(Function),
				expect.any(Function)
			);
		expect(fixture.repository.settle).toHaveBeenCalledWith(
			expect.objectContaining({
				images: [expect.objectContaining({ mimeType: 'image/png', position: 0, sizeBytes: 6 })],
				status: 'succeeded'
			})
		);
		expect(JSON.stringify(fixture.repository.settle.mock.calls)).not.toContain('sk-worker-secret');
	});

	it.each(['integration_unavailable', 'paused'] as const)(
		'preserves a queued result when an unforwarded failure is deferred by %s',
		async (reason) => {
			const fixture = dependencies();
			fixture.repository.settleNotForwarded.mockResolvedValueOnce({
				kind: 'deferred',
				reason
			});
			fixture.imageClient.generate.mockRejectedValueOnce(
				new ImageRelayError({
					code: 'NEW_API_UNREACHABLE',
					kind: 'not_forwarded',
					requestId: 'img_11111111-1111-4111-8111-111111111111'
				})
			);
			const service = new ImageExecutionService(fixture.dependencies, {
				heartbeatIntervalMs: 30_000,
				leaseId: () => leaseId
			});

			await expect(service.execute(jobId)).resolves.toEqual({
				kind: 'deferred',
				reason
			});
			expect(fixture.repository.settle).not.toHaveBeenCalled();
		}
	);

	it('returns a deferred result when the integration fence closes before transport', async () => {
		const fixture = dependencies();
		fixture.repository.markDispatched.mockResolvedValueOnce({ kind: 'integration_unavailable' });
		const service = new ImageExecutionService(fixture.dependencies, {
			heartbeatIntervalMs: 30_000,
			leaseId: () => leaseId
		});

		await expect(service.execute(jobId)).resolves.toEqual({
			kind: 'deferred',
			reason: 'integration_unavailable'
		});
		expect(fixture.repository.settle).not.toHaveBeenCalled();
		expect(fixture.repository.retryNotForwarded).not.toHaveBeenCalled();
	});

	it('does not create transport work when attempt creation observes a stale gate', async () => {
		const fixture = dependencies();
		fixture.repository.startAttempt.mockResolvedValueOnce({ kind: 'paused' });
		const service = new ImageExecutionService(fixture.dependencies, {
			heartbeatIntervalMs: 30_000,
			leaseId: () => leaseId
		});

		await expect(service.execute(jobId)).resolves.toEqual({ kind: 'deferred', reason: 'paused' });
		expect(fixture.workerClient.withTokenKey).not.toHaveBeenCalled();
		expect(fixture.imageClient.generate).not.toHaveBeenCalled();
	});

	it('deletes a late successful output before cancellation settlement', async () => {
		const fixture = dependencies();
		fixture.repository.settle
			.mockResolvedValueOnce({ kind: 'cancel_requested' })
			.mockResolvedValueOnce({ kind: 'settled', status: 'cancelled' });
		const service = new ImageExecutionService(fixture.dependencies, {
			heartbeatIntervalMs: 30_000,
			leaseId: () => leaseId
		});

		await expect(service.execute(jobId)).resolves.toEqual({ kind: 'completed', status: 'cancelled' });
		expect(fixture.repository.settle).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				attempt: expect.objectContaining({ status: 'succeeded' }),
				images: [expect.objectContaining({ storageKey: expect.stringContaining(`/${jobId}/`) })],
				status: 'succeeded'
			})
		);
		expect(fixture.storage.delete).toHaveBeenCalledOnce();
		expect(fixture.repository.settle).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				attempt: expect.objectContaining({ status: 'succeeded' }),
				images: [],
				status: 'cancelled'
			})
		);
		const firstSettlement = fixture.repository.settle.mock.invocationCallOrder[0]!;
		const outputDelete = fixture.storage.delete.mock.invocationCallOrder[0]!;
		const cancellationSettlement = fixture.repository.settle.mock.invocationCallOrder[1]!;
		expect(firstSettlement).toBeLessThan(outputDelete);
		expect(outputDelete).toBeLessThan(cancellationSettlement);
	});

	it('performs at most two explicit safe retries and never delegates them to BullMQ', async () => {
		const fixture = dependencies();
		fixture.imageClient.generate
			.mockRejectedValueOnce(
				new ImageRelayError({
					code: 'NEW_API_NOT_FORWARDED',
					kind: 'not_forwarded',
					requestId: 'img_11111111-1111-4111-8111-111111111111',
					status: 503
				})
			)
			.mockRejectedValueOnce(
				new ImageRelayError({
					code: 'NEW_API_NOT_FORWARDED',
					kind: 'not_forwarded',
					requestId: 'img_22222222-2222-4222-8222-222222222222',
					status: 429
				})
			)
				.mockImplementationOnce(async (input, consume, beforeDispatch) => {
					await beforeDispatch();
					await consume({ base64: Buffer.from('result').toString('base64'), kind: 'base64' }, 0);
					return { outputCount: 1, requestId: input.requestId };
				});
		let attemptNumber = 1;
		fixture.repository.retryNotForwarded.mockImplementation(async (input) => ({
			attempt: {
				id: input.nextAttempt.attemptId,
				number: ++attemptNumber,
				requestId: input.nextAttempt.requestId
			},
			kind: 'retried'
		}));

		const service = new ImageExecutionService(fixture.dependencies, {
				heartbeatIntervalMs: 30_000,
			leaseId: () => leaseId
		});
		await expect(service.execute(jobId)).resolves.toEqual({ kind: 'completed', status: 'succeeded' });
		expect(fixture.imageClient.generate).toHaveBeenCalledTimes(3);
		expect(fixture.repository.retryNotForwarded).toHaveBeenCalledTimes(2);
		expect(fixture.dependencies.sleep).toHaveBeenCalledTimes(2);
	});

	it('moves an untrusted 503 directly to uncertain without retrying', async () => {
		const fixture = dependencies();
		fixture.imageClient.generate.mockRejectedValueOnce(
			new ImageRelayError({
				code: 'NEW_API_REJECTED',
				kind: 'uncertain',
				requestId: 'img_11111111-1111-4111-8111-111111111111',
				status: 503
			})
		);
		const service = new ImageExecutionService(fixture.dependencies, {
				heartbeatIntervalMs: 30_000,
			leaseId: () => leaseId
		});

		await expect(service.execute(jobId)).resolves.toEqual({ kind: 'completed', status: 'uncertain' });
		expect(fixture.imageClient.generate).toHaveBeenCalledTimes(1);
		expect(fixture.repository.retryNotForwarded).not.toHaveBeenCalled();
		expect(fixture.repository.settle).toHaveBeenCalledWith(
			expect.objectContaining({ attempt: expect.objectContaining({ status: 'uncertain' }), status: 'uncertain' })
		);
	});

	it('reports an actionable and sanitized message for an upstream HTTP 400 rejection', async () => {
		const fixture = dependencies();
		fixture.imageClient.generate.mockRejectedValueOnce(
			new ImageRelayError({
				code: 'NEW_API_REJECTED',
				kind: 'failed',
				requestId: 'img_11111111-1111-4111-8111-111111111111',
				status: 400
			})
		);
		const service = new ImageExecutionService(fixture.dependencies, {
			heartbeatIntervalMs: 30_000,
			leaseId: () => leaseId
		});

		await expect(service.execute(jobId)).resolves.toEqual({ kind: 'completed', status: 'failed' });
		expect(fixture.repository.settle).toHaveBeenCalledWith(
			expect.objectContaining({
				errorCode: 'NEW_API_REJECTED',
				errorMessage: expect.stringMatching(
					/^上游拒绝了图片生成请求（HTTP 400）.*服务端 API 权限。请求 ID：img_/
				),
				status: 'failed'
			})
		);
	});

	it('does not automatically retry a locally inferred not-forwarded outcome without a trusted status', async () => {
		const fixture = dependencies();
		fixture.imageClient.generate.mockRejectedValueOnce(
			new ImageRelayError({
				code: 'NEW_API_UNREACHABLE',
				kind: 'not_forwarded',
				requestId: 'img_11111111-1111-4111-8111-111111111111'
			})
		);
		const service = new ImageExecutionService(fixture.dependencies, {
			heartbeatIntervalMs: 30_000,
			leaseId: () => leaseId
		});

		await expect(service.execute(jobId)).resolves.toEqual({ kind: 'completed', status: 'failed' });
		expect(fixture.repository.retryNotForwarded).not.toHaveBeenCalled();
		expect(fixture.repository.settleNotForwarded).toHaveBeenCalledWith(
			expect.objectContaining({
				errorCode: 'NEW_API_UNREACHABLE',
				httpStatus: null,
				jobId
			})
		);
		expect(fixture.repository.settle).not.toHaveBeenCalled();
	});

	it('preserves an unknown dispatch commit outcome without settling or retrying', async () => {
		const fixture = dependencies();
		fixture.repository.markDispatched.mockRejectedValueOnce(
			new ExecutionRepositoryError('COMMIT_OUTCOME_UNKNOWN', 'dispatch commit response was lost')
		);
		const service = new ImageExecutionService(fixture.dependencies, {
			heartbeatIntervalMs: 30_000,
			leaseId: () => leaseId
		});

		await expect(service.execute(jobId)).resolves.toEqual({ kind: 'outcome_unknown' });
		expect(fixture.repository.retryNotForwarded).not.toHaveBeenCalled();
		expect(fixture.repository.settle).not.toHaveBeenCalled();
	});

	it.each([
		[new NewApiWorkerTokenRejectedError(), 'TOKEN_REJECTED'],
		[new NewApiWorkerTokenIpRejectedError(), 'TOKEN_IP_NOT_ALLOWED']
	])('fails a rejected Token before the image relay is dispatched', async (error, code) => {
		const fixture = dependencies();
		fixture.workerClient.withTokenKey.mockRejectedValueOnce(error);
		const service = new ImageExecutionService(fixture.dependencies, {
				heartbeatIntervalMs: 30_000,
			leaseId: () => leaseId
		});

		await expect(service.execute(jobId)).resolves.toEqual({ kind: 'completed', status: 'failed' });
		expect(fixture.repository.markDispatched).not.toHaveBeenCalled();
		expect(fixture.imageClient.generate).not.toHaveBeenCalled();
		expect(fixture.repository.settle).toHaveBeenCalledWith(
			expect.objectContaining({
				attempt: expect.objectContaining({ errorCode: code, httpStatus: null, status: 'failed' }),
				errorCode: code,
				status: 'failed'
			})
		);
	});

	it('settles upstream success as failed and removes partial outputs when validation/storage fails', async () => {
		const fixture = dependencies();
		fixture.storage.putImage.mockRejectedValueOnce(new Error('disk unavailable'));
		const service = new ImageExecutionService(fixture.dependencies, {
				heartbeatIntervalMs: 30_000,
			leaseId: () => leaseId
		});

		await expect(service.execute(jobId)).resolves.toEqual({ kind: 'completed', status: 'failed' });
		expect(fixture.repository.settle).toHaveBeenCalledWith(
			expect.objectContaining({
				attempt: expect.objectContaining({ httpStatus: 200, status: 'succeeded' }),
				errorCode: 'OUTPUT_STORAGE_FAILED',
				images: [],
				status: 'failed'
			})
		);
	});

	it('removes earlier streamed outputs when a later output cannot be materialized', async () => {
		const fixture = dependencies();
		fixture.repository.claim.mockResolvedValueOnce({
			job: { ...claimedJob(), requestedOutputs: 2 },
			kind: 'claimed',
			leaseId
		});
		fixture.imageClient.generate.mockImplementationOnce(async (input, consume, beforeDispatch) => {
			await beforeDispatch();
			await consume({ base64: Buffer.from('first').toString('base64'), kind: 'base64' }, 0);
			await consume({ base64: Buffer.from('second').toString('base64'), kind: 'base64' }, 1);
			return { outputCount: 2, requestId: input.requestId };
		});
		fixture.imageClient.materialize
			.mockResolvedValueOnce(Buffer.from('first'))
			.mockRejectedValueOnce(new Error('second output unavailable'));
		const service = new ImageExecutionService(fixture.dependencies, {
			heartbeatIntervalMs: 30_000,
			leaseId: () => leaseId
		});

		await expect(service.execute(jobId)).resolves.toEqual({ kind: 'completed', status: 'failed' });
		expect(fixture.storage.delete).toHaveBeenCalledTimes(1);
		expect(fixture.storage.delete).toHaveBeenCalledWith(expect.stringContaining(`/`));
		expect(fixture.repository.settle).toHaveBeenCalledWith(
			expect.objectContaining({
				attempt: expect.objectContaining({ httpStatus: 200, status: 'succeeded' }),
				errorCode: 'OUTPUT_STORAGE_FAILED',
				images: [],
				status: 'failed'
			})
		);
	});
});
