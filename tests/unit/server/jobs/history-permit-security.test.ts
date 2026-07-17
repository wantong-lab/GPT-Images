import { Readable } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { HistoryRepositoryError } from '$lib/server/jobs/history-repository';
import { ImageHistoryService } from '$lib/server/jobs/history-service';

const ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ADMIN_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const JOB_ID = '44444444-4444-4444-8444-444444444444';
const IMAGE_ID = '55555555-5555-4555-8555-555555555555';
const OTHER_IMAGE_ID = '66666666-6666-4666-8666-666666666666';
const STORAGE_KEY = `users/${USER_ID}/${JOB_ID}/${IMAGE_ID}.png`;
const NOW = new Date('2026-07-17T12:00:00.000Z');

function image() {
	return {
		height: 2,
		id: IMAGE_ID,
		jobId: JOB_ID,
		mimeType: 'image/png',
		sha256: 'a'.repeat(64),
		sizeBytes: 3,
		storageKey: STORAGE_KEY,
		userId: USER_ID,
		width: 2
	};
}

function fixture() {
	const values = new Map<string, string>();
	const redis = {
		eval: vi.fn(async (_script: string, keyCount: number, key: string) => {
			if (keyCount !== 1) throw new Error('unexpected key count');
			const value = values.get(key) ?? null;
			if (value !== null) values.delete(key);
			return value;
		}),
		set: vi.fn(
			async (key: string, value: string, expiryMode: string, ttl: number, condition: string) => {
				if (expiryMode !== 'EX' || ttl !== 60 || condition !== 'NX') {
					throw new Error('unsafe permit storage options');
				}
				if (values.has(key)) return null;
				values.set(key, value);
				return 'OK';
			}
		)
	};
	const repository = {
		getAdminImage: vi.fn(async () => image()),
		recordAdminImageAccess: vi.fn(async () => undefined)
	};
	const storage = {
		openRead: vi.fn(async () => Readable.from(Buffer.from('png'))),
		stat: vi.fn(async () => ({ key: STORAGE_KEY, mtimeMs: NOW.getTime(), sizeBytes: 3 }))
	};
	const service = new ImageHistoryService({
		now: () => NOW,
		redis: redis as never,
		repository: repository as never,
		storage: storage as never
	});
	return { redis, repository, service, storage, values };
}

async function issue(
	current: ReturnType<typeof fixture>,
	requestId = 'req_admin_image_access'
): Promise<string> {
	const result = await current.service.createAdminImagePermit({
		adminId: ADMIN_ID,
		imageId: IMAGE_ID,
		reason: 'inspect corrupt output',
		requestId
	});
	expect(result.expiresAt).toEqual(new Date(NOW.getTime() + 60_000));
	return result.permit;
}

describe('administrator image permits', () => {
	it('stores only a SHA-256 permit key with a 60-second NX TTL and the full audit binding', async () => {
		const current = fixture();
		const permit = await issue(current);

		expect(permit).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(current.redis.set).toHaveBeenCalledOnce();
		const [key, value, expiryMode, ttl, condition] = current.redis.set.mock.calls[0]!;
		expect(key).toMatch(/^admin-image-access:[0-9a-f]{64}$/);
		expect(key).not.toContain(permit);
		expect(expiryMode).toBe('EX');
		expect(ttl).toBe(60);
		expect(condition).toBe('NX');
		expect(JSON.parse(value)).toEqual({
			admin_id: ADMIN_ID,
			image_id: IMAGE_ID,
			request_id: 'req_admin_image_access',
			version: 1
		});
		expect(current.repository.recordAdminImageAccess).toHaveBeenCalledWith({
			actorUserId: ADMIN_ID,
			imageId: IMAGE_ID,
			reason: 'inspect corrupt output',
			requestId: 'req_admin_image_access'
		});
	});

	it('consumes a permit exactly once and binds it to both administrator and image', async () => {
		const current = fixture();
		const validPermit = await issue(current, 'req_once');
		const opened = await current.service.openAdminImage({
			adminId: ADMIN_ID,
			imageId: IMAGE_ID,
			permit: validPermit
		});
		expect(opened.image.id).toBe(IMAGE_ID);
		opened.stream.destroy();
		await expect(
			current.service.openAdminImage({
				adminId: ADMIN_ID,
				imageId: IMAGE_ID,
				permit: validPermit
			})
		).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

		const adminBoundPermit = await issue(current, 'req_admin_binding');
		await expect(
			current.service.openAdminImage({
				adminId: OTHER_ADMIN_ID,
				imageId: IMAGE_ID,
				permit: adminBoundPermit
			})
		).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
		await expect(
			current.service.openAdminImage({
				adminId: ADMIN_ID,
				imageId: IMAGE_ID,
				permit: adminBoundPermit
			})
		).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

		const imageBoundPermit = await issue(current, 'req_image_binding');
		await expect(
			current.service.openAdminImage({
				adminId: ADMIN_ID,
				imageId: OTHER_IMAGE_ID,
				permit: imageBoundPermit
			})
		).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
		await expect(
			current.service.openAdminImage({
				adminId: ADMIN_ID,
				imageId: IMAGE_ID,
				permit: imageBoundPermit
			})
		).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

		expect(current.values.size).toBe(0);
	});

	it('does not publish any permit until the image check and durable audit both complete', async () => {
		const current = fixture();
		current.repository.recordAdminImageAccess.mockRejectedValueOnce(new Error('audit unavailable'));

		await expect(issue(current, 'req_audit_failure')).rejects.toMatchObject({
			code: 'INTERNAL_ERROR',
			status: 500
		});
		expect(current.repository.getAdminImage).toHaveBeenCalledWith(IMAGE_ID);
		expect(current.repository.recordAdminImageAccess).toHaveBeenCalledOnce();
		expect(current.redis.set).not.toHaveBeenCalled();
		expect(current.values.size).toBe(0);
	});

	it('calls the audit before Redis even on the successful path', async () => {
		const current = fixture();
		await issue(current, 'req_order');

		expect(current.repository.getAdminImage.mock.invocationCallOrder[0]).toBeLessThan(
			current.repository.recordAdminImageAccess.mock.invocationCallOrder[0]!
		);
		expect(current.repository.recordAdminImageAccess.mock.invocationCallOrder[0]).toBeLessThan(
			current.redis.set.mock.invocationCallOrder[0]!
		);
	});

	it('fails closed after auditing when Redis cannot store the permit', async () => {
		const current = fixture();
		current.redis.set.mockRejectedValueOnce(new Error('redis unavailable'));

		await expect(issue(current, 'req_redis_set_failure')).rejects.toMatchObject({
			code: 'INTERNAL_ERROR',
			status: 500
		});
		expect(current.repository.recordAdminImageAccess).toHaveBeenCalledOnce();
		expect(current.repository.recordAdminImageAccess.mock.invocationCallOrder[0]).toBeLessThan(
			current.redis.set.mock.invocationCallOrder[0]!
		);
		expect(current.values.size).toBe(0);
	});

	it('fails closed when Redis cannot atomically consume a permit', async () => {
		const current = fixture();
		const permit = await issue(current, 'req_redis_eval_failure');
		current.redis.eval.mockRejectedValueOnce(new Error('redis unavailable'));

		await expect(
			current.service.openAdminImage({ adminId: ADMIN_ID, imageId: IMAGE_ID, permit })
		).rejects.toMatchObject({ code: 'INTERNAL_ERROR', status: 500 });
		expect(current.repository.getAdminImage).toHaveBeenCalledTimes(1);
		expect(current.storage.openRead).not.toHaveBeenCalled();
	});

	it('treats expired, absent, malformed, and tampered Redis permits as forbidden', async () => {
		const current = fixture();
		await expect(
			current.service.openAdminImage({
				adminId: ADMIN_ID,
				imageId: IMAGE_ID,
				permit: 'x'.repeat(43)
			})
		).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
		await expect(
			current.service.openAdminImage({
				adminId: ADMIN_ID,
				imageId: IMAGE_ID,
				permit: 'not-a-permit'
			})
		).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
		expect(current.redis.eval).toHaveBeenCalledTimes(1);

		const permit = await issue(current, 'req_tampered');
		const [key] = current.redis.set.mock.calls.at(-1)!;
		current.values.set(
			key,
			JSON.stringify({ admin_id: ADMIN_ID, image_id: OTHER_IMAGE_ID, request_id: 'req_tampered', version: 1 })
		);
		await expect(
			current.service.openAdminImage({ adminId: ADMIN_ID, imageId: IMAGE_ID, permit })
		).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
		expect(current.values.has(key)).toBe(false);

		for (const payload of [
			{ admin_id: ADMIN_ID, image_id: IMAGE_ID, version: 1 },
			{
				admin_id: ADMIN_ID,
				extra: true,
				image_id: IMAGE_ID,
				request_id: 'req_extra_field',
				version: 1
			}
		]) {
			const malformedPermit = await issue(current, 'req_malformed_binding');
			const [malformedKey] = current.redis.set.mock.calls.at(-1)!;
			current.values.set(malformedKey, JSON.stringify(payload));
			await expect(
				current.service.openAdminImage({
					adminId: ADMIN_ID,
					imageId: IMAGE_ID,
					permit: malformedPermit
				})
			).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
		}
		expect(current.storage.openRead).not.toHaveBeenCalled();
	});

	it('does not audit or touch Redis when the target image cannot be authorized', async () => {
		const current = fixture();
		current.repository.getAdminImage.mockRejectedValueOnce(
			new HistoryRepositoryError('NOT_FOUND', 'image missing')
		);

		await expect(issue(current, 'req_missing_image')).rejects.toMatchObject({
			code: 'RESOURCE_NOT_FOUND',
			status: 404
		});
		expect(current.repository.recordAdminImageAccess).not.toHaveBeenCalled();
		expect(current.redis.set).not.toHaveBeenCalled();
	});
});
