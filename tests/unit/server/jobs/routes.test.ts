import { beforeEach, describe, expect, it, vi } from 'vitest';

const runtimeMocks = vi.hoisted(() => ({ getJobSubmissionRuntime: vi.fn() }));
const configMocks = vi.hoisted(() => ({ getConfig: vi.fn() }));

vi.mock('$lib/server/jobs/runtime', () => runtimeMocks);
vi.mock('$lib/server/config', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/config')>()),
	getConfig: configMocks.getConfig
}));

import { POST } from '../../../../src/routes/api/v1/jobs/+server';
import type { RequestAuth } from '$lib/server/auth/types';

const APP_ORIGIN = 'https://images.example.test';
const CSRF_TOKEN = 'c'.repeat(43);
const IDEMPOTENCY_KEY = 'aaaaaaaa-1111-4111-a111-111111111111';
const CONVERSATION_ID = 'bbbbbbbb-2222-4222-b222-222222222222';

function authenticated(): RequestAuth {
	return {
		csrfToken: CSRF_TOKEN,
		kind: 'authenticated',
		refreshCookie: false,
		sessionExpiresAt: new Date('2026-07-17T18:00:00Z'),
		sessionId: '22222222-2222-4222-8222-222222222222',
		storage: {
			quotaBytes: 5_368_709_120,
			reservedBytes: 0,
			resultBytes: 0,
			temporaryBytes: 0,
			unlimited: false
		},
		user: {
			id: '33333333-3333-4333-8333-333333333333',
			newApiUserId: 7,
			role: 1,
			username: 'user'
		}
	};
}

function request(options: {
	auth?: RequestAuth;
	headers?: Record<string, string>;
	query?: string;
} = {}) {
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			controller.enqueue(new TextEncoder().encode('--not-read--'));
			controller.close();
		}
	});
	const url = new URL(`${APP_ORIGIN}/api/v1/jobs${options.query ?? ''}`);
	const eventRequest = new Request(url, {
		body,
		duplex: 'half',
		headers: {
			'Content-Type': 'multipart/form-data; boundary=jobs-test',
			'Idempotency-Key': IDEMPOTENCY_KEY,
			Origin: APP_ORIGIN,
			'X-Conversation-Id': CONVERSATION_ID,
			'X-CSRF-Token': CSRF_TOKEN,
			...options.headers
		},
		method: 'POST'
	} as RequestInit & { duplex: 'half' });
	return {
		locals: { auth: options.auth ?? authenticated(), requestId: 'req_jobs_route' },
		request: eventRequest,
		url
	};
}

beforeEach(() => {
	configMocks.getConfig.mockReset();
	configMocks.getConfig.mockReturnValue({ appOrigin: APP_ORIGIN });
	runtimeMocks.getJobSubmissionRuntime.mockReset();
});

describe('POST /api/v1/jobs', () => {
	it.each([
		[{ clearCookie: false, kind: 'anonymous' } as RequestAuth, 401, 'AUTHENTICATION_REQUIRED'],
		[{ kind: 'unavailable' } as RequestAuth, 503, 'AUTH_SERVICE_UNAVAILABLE']
	])('rejects protected auth state before reading multipart body', async (auth, status, code) => {
		const event = request({ auth });
		const response = await POST(event as never);

		expect(response.status).toBe(status);
		expect(await response.json()).toMatchObject({ error: { code } });
		expect(event.request.bodyUsed).toBe(false);
		expect(runtimeMocks.getJobSubmissionRuntime).not.toHaveBeenCalled();
	});

	it.each([
		[{ Origin: 'https://attacker.example' }, '', 'CSRF_REJECTED'],
		[{ 'X-CSRF-Token': 'd'.repeat(43) }, '', 'CSRF_REJECTED'],
		[{}, '?user_id=8', 'INVALID_REQUEST'],
		[{ 'Idempotency-Key': 'not-a-uuid' }, '', 'INVALID_REQUEST'],
		[{ 'Idempotency-Key': IDEMPOTENCY_KEY.toUpperCase() }, '', 'INVALID_REQUEST'],
		[{ 'X-Conversation-Id': 'not-a-uuid' }, '', 'INVALID_REQUEST'],
		[{ 'X-Conversation-Id': CONVERSATION_ID.toUpperCase() }, '', 'INVALID_REQUEST']
	])('rejects invalid request metadata before consuming body', async (headers, query, code) => {
		const event = request({ headers, query });
		const response = await POST(event as never);

		expect(response.status).toBe(code === 'CSRF_REJECTED' ? 403 : 400);
		expect(await response.json()).toMatchObject({ error: { code } });
		expect(event.request.bodyUsed).toBe(false);
		expect(runtimeMocks.getJobSubmissionRuntime).not.toHaveBeenCalled();
	});

	it.each([
		['created', 202],
		['replayed', 200]
	] as const)('returns the durable queued job for a %s submission', async (disposition, status) => {
		const job = {
			conversationId: CONVERSATION_ID,
			createdAt: new Date('2026-07-17T10:00:00.000Z'),
			id: '44444444-4444-4444-8444-444444444444',
			reservationBytes: 104_857_600,
			status: 'queued' as const
		};
		const submit = vi.fn().mockResolvedValue({ disposition, job });
		runtimeMocks.getJobSubmissionRuntime.mockReturnValue({ service: { submit } });
		const event = request();

		const response = await POST(event as never);

		expect(response.status).toBe(status);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(await response.json()).toEqual({
			job: {
				conversation_id: CONVERSATION_ID,
				created_at: '2026-07-17T10:00:00.000Z',
				id: job.id,
				reserved_bytes: 104_857_600,
				status: 'queued'
			},
			poll_after_ms: 1500
		});
		expect(submit).toHaveBeenCalledWith({
			conversationId: CONVERSATION_ID,
			idempotencyKey: IDEMPOTENCY_KEY,
			identity: { newApiUserId: 7, userId: '33333333-3333-4333-8333-333333333333' },
			request: event.request,
			requestId: 'req_jobs_route'
		});
	});

	it('maps unexpected service failures without leaking their message', async () => {
		runtimeMocks.getJobSubmissionRuntime.mockReturnValue({
			service: { submit: vi.fn().mockRejectedValue(new Error('secret path /data/images/key')) }
		});

		const response = await POST(request() as never);

		expect(response.status).toBe(500);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(JSON.stringify(await response.json())).toBe(
			'{"error":{"code":"INTERNAL_ERROR","details":{},"message":"服务器暂时无法处理请求。","request_id":"req_jobs_route"}}'
		);
	});
});
