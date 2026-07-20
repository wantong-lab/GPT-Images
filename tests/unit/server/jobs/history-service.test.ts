import { Readable } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { AppError } from '$lib/server/errors';
import {
	HistoryRepositoryError,
	type HistoryJobSummary
} from '$lib/server/jobs/history-repository';
import {
	conversationDetailJson,
	conversationSummaryJson,
	decodeHistoryCursor,
	encodeHistoryCursor,
	ImageHistoryService,
	imageContentResponse,
	historySummaryJson
} from '$lib/server/jobs/history-service';

const userId = '11111111-1111-4111-8111-111111111111';
const adminId = '22222222-2222-4222-8222-222222222222';
const jobId = '33333333-3333-4333-8333-333333333333';
const conversationId = '55555555-5555-4555-8555-555555555555';
const imageId = '44444444-4444-4444-8444-444444444444';
const key = `users/${userId}/${jobId}/${imageId}.png`;
const now = new Date('2026-07-17T12:00:00.000Z');

function authorizedImage() {
	return {
		height: 2,
		id: imageId,
		jobId,
		mimeType: 'image/png',
		sha256: 'a'.repeat(64),
		sizeBytes: 3,
		storageKey: key,
		userId,
		width: 2
	};
}

function historySummary(prompt: string | null): HistoryJobSummary {
	return {
		attemptCount: 1,
		cancelRequestedAt: null,
		createdAt: now,
		errorCode: null,
		errorMessage: null,
		finishedAt: now,
		id: jobId,
		imageCount: 1,
		mode: 'generation',
		model: 'gpt-image-1',
		prompt,
		requestedOutputs: 1,
		reservationBytes: 0,
		status: 'succeeded',
		updatedAt: now
	};
}

function fixture() {
	const values = new Map<string, string>();
	const redis = {
		del: vi.fn(async (keyValue: string) => (values.delete(keyValue) ? 1 : 0)),
		eval: vi.fn(async (_script: string, _count: number, keyValue: string) => {
			const value = values.get(keyValue) ?? null;
			if (value !== null) values.delete(keyValue);
			return value;
		}),
		set: vi.fn(async (keyValue: string, value: string) => {
			if (values.has(keyValue)) return null;
			values.set(keyValue, value);
			return 'OK';
		})
	};
	const repository = {
		cancel: vi.fn(async () => ({ kind: 'cancelled' as const, status: 'cancelled' as const })),
		get: vi.fn(),
		getConversation: vi.fn(),
		getAdminImage: vi.fn(async () => authorizedImage()),
		getOwnedImage: vi.fn(async () => authorizedImage()),
		list: vi.fn(),
		listConversations: vi.fn(),
		recordAdminImageAccess: vi.fn(async () => undefined),
		requestConversationDelete: vi.fn(async () => ({ alreadyPending: false, pendingFiles: 3 })),
		requestImageDelete: vi.fn(async () => ({ alreadyPending: false, pendingFiles: 1 })),
		requestJobDelete: vi.fn(async () => ({ alreadyPending: false, pendingFiles: 2 }))
	};
	const storage = {
		openRead: vi.fn(async () => Readable.from(Buffer.from('png'))),
		stat: vi.fn(async () => ({ key, mtimeMs: now.getTime(), sizeBytes: 3 }))
	};
	const removeQueued = vi.fn(async () => undefined);
	const service = new ImageHistoryService({
		now: () => now,
		redis: redis as never,
		removeQueued,
		repository: repository as never,
		storage: storage as never
	});
	return { redis, removeQueued, repository, service, storage, values };
}

describe('history cursor', () => {
	it('round-trips the exact descending keyset cursor and rejects malformed input', () => {
		const cursor = { createdAtCursor: '2026-07-17T12:00:00.123456Z', id: jobId };
		expect(decodeHistoryCursor(encodeHistoryCursor(cursor))).toEqual(cursor);
		expect(() => decodeHistoryCursor(Buffer.from('{}').toString('base64url'))).toThrowError(AppError);
		expect(() =>
			decodeHistoryCursor(
				Buffer.from(
					JSON.stringify({ created_at: now.toISOString(), id: jobId, version: 1 })
				).toString('base64url')
			)
		).toThrowError(AppError);
		expect(() => decodeHistoryCursor('../escape')).toThrowError(AppError);
	});
});

describe('ImageHistoryService', () => {
	it('publishes conversation summaries and ordered job details without storage keys', async () => {
		const current = fixture();
		const summary = {
			conversationId,
			createdAt: now,
			imageCount: 2,
			jobCount: 2,
			latestJobId: jobId,
			model: 'gpt-image-1',
			prompt: '连续创作一座未来城市',
			status: 'succeeded' as const,
			updatedAt: now
		};
		const job = {
			...historySummary('连续创作一座未来城市'),
			images: [
				{
					createdAt: now,
					expiresAt: null,
					height: 1024,
					id: imageId,
					mimeType: 'image/png',
					position: 0,
					sha256: 'a'.repeat(64),
					sizeBytes: 3,
					width: 1024
				}
			],
			params: { output_format: 'png' },
			retryOfJobId: null,
			tokenId: 42
		};
		current.repository.listConversations.mockResolvedValueOnce({
			items: [summary],
			nextCursor: null
		});
		current.repository.getConversation.mockResolvedValueOnce({
			conversationId,
			jobs: [job]
		});

		await expect(current.service.listConversations({ userId })).resolves.toEqual({
			conversations: [conversationSummaryJson(summary)],
			nextCursor: null
		});
		const detail = await current.service.getConversation(conversationId, userId);
		expect(detail).toEqual(conversationDetailJson({ conversationId, jobs: [job] }));
		expect(JSON.stringify(detail)).not.toContain('storageKey');
	});

	it('deletes a complete conversation through one owner-scoped repository transaction', async () => {
		const current = fixture();

		await expect(
			current.service.deleteConversation({
				conversationId,
				requestId: 'req_delete_conversation',
				userId
			})
		).resolves.toEqual({ pendingFiles: 3 });
		expect(current.repository.requestConversationDelete).toHaveBeenCalledWith({
			actorUserId: userId,
			conversationId,
			requestId: 'req_delete_conversation',
			userId
		});
	});

	it('publishes a bounded title from the first non-empty prompt line without exposing the prompt', () => {
		const titled = historySummaryJson(historySummary('\n \t\n  未来主义   海边\t美术馆  \n不应进入标题'));
		expect(titled).toMatchObject({ model: 'gpt-image-1', title: '未来主义 海边 美术馆' });
		expect(titled).not.toHaveProperty('prompt');
		expect(historySummaryJson(historySummary(null))).toMatchObject({ title: '历史创作' });
		expect(historySummaryJson(historySummary('图'.repeat(40)))).toMatchObject({
			title: `${'图'.repeat(31)}…`
		});
	});

	it('maps owner-scoped misses to a path-independent 404', async () => {
		const current = fixture();
		current.repository.get.mockRejectedValueOnce(
			new HistoryRepositoryError('NOT_FOUND', 'another user owns /private/path')
		);

		await expect(current.service.get(jobId, userId)).rejects.toMatchObject({
			code: 'RESOURCE_NOT_FOUND',
			status: 404
		});
	});

	it('removes a stale BullMQ record only after PostgreSQL cancels a queued job', async () => {
		const current = fixture();

		await expect(current.service.cancel(jobId, userId)).resolves.toEqual({
			kind: 'cancelled',
			status: 'cancelled'
		});

		expect(current.repository.cancel).toHaveBeenCalledWith(jobId, userId);
		expect(current.removeQueued).toHaveBeenCalledWith(jobId);
	});

	it('returns DELETE_PENDING for repeated image deletion without releasing storage itself', async () => {
		const current = fixture();
		current.repository.requestImageDelete.mockResolvedValueOnce({
			alreadyPending: true,
			pendingFiles: 1
		});

		await expect(
			current.service.deleteImage({ imageId, requestId: 'req_delete', userId })
		).rejects.toMatchObject({ code: 'DELETE_PENDING', status: 409 });
		expect(current.storage.openRead).not.toHaveBeenCalled();
	});

	it('issues an audited 60-second permit and consumes it exactly once for the bound admin/image', async () => {
		const current = fixture();
		const issued = await current.service.createAdminImagePermit({
			adminId,
			imageId,
			reason: 'inspect corrupt output',
			requestId: 'req_admin_access'
		});

		expect(issued.permit).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(issued.expiresAt).toEqual(new Date(now.getTime() + 60_000));
		expect(current.repository.recordAdminImageAccess).toHaveBeenCalledWith({
			actorUserId: adminId,
			imageId,
			reason: 'inspect corrupt output',
			requestId: 'req_admin_access'
		});
		await expect(
			current.service.openAdminImage({ adminId, imageId, permit: issued.permit })
		).resolves.toMatchObject({ image: { id: imageId } });
		await expect(
			current.service.openAdminImage({ adminId, imageId, permit: issued.permit })
		).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
	});

	it('never publishes a usable administrator permit before its audit commits', async () => {
		const current = fixture();
		current.repository.recordAdminImageAccess.mockRejectedValueOnce(new Error('audit unavailable'));

		await expect(
			current.service.createAdminImagePermit({
				adminId,
				imageId,
				reason: 'inspect output',
				requestId: 'req_admin_audit_failure'
			})
		).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

		expect(current.redis.set).not.toHaveBeenCalled();
		expect(current.values.size).toBe(0);
	});

	it('keeps the audit when Redis is unavailable without creating a permit', async () => {
		const current = fixture();
		current.redis.set.mockRejectedValueOnce(new Error('redis unavailable'));

		await expect(
			current.service.createAdminImagePermit({
				adminId,
				imageId,
				reason: 'inspect output',
				requestId: 'req_admin_redis_failure'
			})
		).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

		expect(current.repository.recordAdminImageAccess).toHaveBeenCalledOnce();
		expect(current.values.size).toBe(0);
		expect(current.repository.recordAdminImageAccess.mock.invocationCallOrder[0]).toBeLessThan(
			current.redis.set.mock.invocationCallOrder[0]!
		);
	});

	it('streams an authorized image with ETag and never exposes its storage key', async () => {
		const content = { image: authorizedImage(), stream: Readable.from(Buffer.from('png')) };
		const response = imageContentResponse(
			content,
			new Request(`https://images.example.test/api/v1/images/${imageId}/content`)
		);

		expect(response.status).toBe(200);
		expect(response.headers.get('ETag')).toBe(`"${'a'.repeat(64)}"`);
		expect(response.headers.get('Content-Disposition')).toContain(`image-${imageId}.png`);
		expect(JSON.stringify([...response.headers])).not.toContain(key);
		expect(Buffer.from(await response.arrayBuffer()).toString()).toBe('png');
	});
});
