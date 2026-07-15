import { describe, expect, it } from 'vitest';
import { AppError, errorResponse } from '$lib/server/errors';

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
		expect(await response.json()).toMatchObject({
			error: { code: 'SERVICE_PAUSED', request_id: 'req_test' }
		});
	});
});
