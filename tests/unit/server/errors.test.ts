import { describe, expect, it } from 'vitest';
import { AppError, errorResponse, normalizePublicError } from '$lib/server/errors';

const rawKeyCanary = 'sk-canary-raw-key-1234567890';

describe('error responses', () => {
	it('does not expose unexpected error details', async () => {
		const response = errorResponse(new Error('sk-sensitive-value'), 'req_test');

		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({
			error: {
				code: 'INTERNAL_ERROR',
				details: {},
				message: '服务器暂时无法处理请求。',
				request_id: 'req_test'
			}
		});
	});

	it('returns explicit public application errors', async () => {
		const response = errorResponse(new AppError('SERVICE_PAUSED', '生成服务已暂停。', 503), 'req_test');

		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			error: {
				code: 'SERVICE_PAUSED',
				details: {},
				message: '生成服务已暂停。',
				request_id: 'req_test'
			}
		});
	});

	it('uses the predefined status and message instead of caller-controlled values', () => {
		const normalized = normalizePublicError(
			new AppError('SERVICE_PAUSED', `upstream leaked ${rawKeyCanary}`, 418, {
				message: rawKeyCanary
			})
		);

		expect(normalized).toEqual({
			code: 'SERVICE_PAUSED',
			details: {},
			message: '生成服务已暂停。',
			status: 503
		});
		expect(JSON.stringify(normalized)).not.toContain(rawKeyCanary);
	});

	it('recursively strips unapproved details and never returns a raw Key canary', async () => {
		const response = errorResponse(
			new AppError('DEPENDENCIES_NOT_READY', rawKeyCanary, 200, {
				checks: {
					diagnostic: {
						authorization: `Bearer ${rawKeyCanary}`,
						message: rawKeyCanary
					},
					postgres: 'unavailable',
					redis: 'ok',
					storage: 'ok'
				},
				key: rawKeyCanary,
				nested: { details: [{ message: rawKeyCanary }] }
			}),
			'req_canary'
		);
		const body = await response.text();

		expect(response.status).toBe(503);
		expect(body).not.toContain(rawKeyCanary);
		expect(JSON.parse(body)).toEqual({
			error: {
				code: 'DEPENDENCIES_NOT_READY',
				details: {
					checks: { postgres: 'unavailable', redis: 'ok', storage: 'ok' }
				},
				message: '服务依赖未就绪。',
				request_id: 'req_canary'
			}
		});
	});

	it('replaces a credential-shaped request id in both the response body and header', async () => {
		const unsafeRequestId = `req_${rawKeyCanary}_suffix`;
		const response = errorResponse(new AppError('INVALID_REQUEST', 'ignored'), unsafeRequestId);
		const body = await response.json();
		const publicRequestId = body.error.request_id as string;

		expect(publicRequestId).not.toBe(unsafeRequestId);
		expect(response.headers.get('X-Request-Id')).toBe(publicRequestId);
		expect(JSON.stringify({ body, headers: [...response.headers] })).not.toContain(rawKeyCanary);
	});

	it('downgrades unknown application codes to a generic internal error', () => {
		expect(
			normalizePublicError(new AppError('CALLER_CONTROLLED', rawKeyCanary, 200, { value: rawKeyCanary }))
		).toEqual({
			code: 'INTERNAL_ERROR',
			details: {},
			message: '服务器暂时无法处理请求。',
			status: 500
		});
	});
});
