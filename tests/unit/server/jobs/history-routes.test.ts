import { Readable } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const runtimeMocks = vi.hoisted(() => ({ getImageHistoryRuntime: vi.fn() }));
const submissionRuntimeMocks = vi.hoisted(() => ({ getJobSubmissionRuntime: vi.fn() }));
const configMocks = vi.hoisted(() => ({ getConfig: vi.fn() }));

vi.mock('$lib/server/jobs/history-runtime', () => runtimeMocks);
vi.mock('$lib/server/jobs/runtime', () => submissionRuntimeMocks);
vi.mock('$lib/server/config', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/config')>()),
	getConfig: configMocks.getConfig
}));

import { POST as createAdminPermit } from '../../../../src/routes/api/v1/admin/images/[image_id]/access/+server';
import {
	GET as getAdminImage,
	HEAD as headAdminImage
} from '../../../../src/routes/api/v1/admin/images/[image_id]/content/+server';
import { DELETE as deleteImage } from '../../../../src/routes/api/v1/images/[image_id]/+server';
import { GET as getImage } from '../../../../src/routes/api/v1/images/[image_id]/content/+server';
import { GET as listConversations } from '../../../../src/routes/api/v1/conversations/+server';
import {
	DELETE as deleteConversation,
	GET as getConversation
} from '../../../../src/routes/api/v1/conversations/[conversation_id]/+server';
import { GET as listJobs } from '../../../../src/routes/api/v1/jobs/+server';
import {
	DELETE as deleteJob,
	GET as getJob
} from '../../../../src/routes/api/v1/jobs/[job_id]/+server';
import { POST as cancelJob } from '../../../../src/routes/api/v1/jobs/[job_id]/cancel/+server';
import { POST as regenerateJob } from '../../../../src/routes/api/v1/jobs/[job_id]/regenerate/+server';
import { POST as retryJob } from '../../../../src/routes/api/v1/jobs/[job_id]/retry/+server';
import type { RequestAuth, UserRole } from '$lib/server/auth/types';
import { AppError } from '$lib/server/errors';
import type { CancelJobResult } from '$lib/server/jobs/history-repository';

const APP_ORIGIN = 'https://images.example.test';
const CSRF_TOKEN = 'c'.repeat(43);
const USER_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = '22222222-2222-4222-8222-222222222222';
const FOREIGN_USER_ID = '33333333-3333-4333-8333-333333333333';
const JOB_ID = '44444444-4444-4444-8444-444444444444';
const CONVERSATION_ID = '99999999-9999-4999-8999-999999999999';
const IMAGE_ID = '55555555-5555-4555-8555-555555555555';
const PERMIT = 'p'.repeat(43);
const SHA256 = 'a'.repeat(64);
const IDEMPOTENCY_KEY = '88888888-8888-4888-8888-888888888888';

function authenticated(role: UserRole = 1): RequestAuth {
	const id = role === 1 ? USER_ID : ADMIN_ID;
	return {
		csrfToken: CSRF_TOKEN,
		kind: 'authenticated',
		refreshCookie: false,
		sessionExpiresAt: new Date('2026-07-17T20:00:00.000Z'),
		sessionId: role === 1 ? '66666666-6666-4666-8666-666666666666' : '77777777-7777-4777-8777-777777777777',
		storage: {
			quotaBytes: 5_368_709_120,
			reservedBytes: 0,
			resultBytes: 3,
			temporaryBytes: 0,
			unlimited: false
		},
		user: { id, newApiUserId: role === 1 ? 7 : 8, role, username: role === 1 ? 'user' : 'admin' }
	};
}

function authorizedImage(userId = USER_ID) {
	return {
		height: 2,
		id: IMAGE_ID,
		jobId: JOB_ID,
		mimeType: 'image/png',
		sha256: SHA256,
		sizeBytes: 3,
		storageKey: `users/${userId}/${JOB_ID}/${IMAGE_ID}.png`,
		userId,
		width: 2
	};
}

function serviceFixture() {
	return {
		cancel: vi.fn(
			async (): Promise<CancelJobResult> => ({ kind: 'cancelled', status: 'cancelled' })
		),
		createAdminImagePermit: vi.fn(async () => ({
			expiresAt: new Date('2026-07-17T12:01:00.000Z'),
			permit: PERMIT
		})),
		deleteImage: vi.fn(async () => undefined),
		deleteConversation: vi.fn(async () => ({ pendingFiles: 4 })),
		deleteJob: vi.fn(async () => ({ pendingFiles: 2 })),
		get: vi.fn(async () => ({ id: JOB_ID, images: [], status: 'succeeded' })),
		getConversation: vi.fn(async () => ({ id: CONVERSATION_ID, jobs: [{ id: JOB_ID }] })),
		list: vi.fn(async () => ({
			jobs: [{ id: JOB_ID, status: 'succeeded', title: '未来主义海边美术馆' }],
			nextCursor: 'next_cursor'
		})),
		listConversations: vi.fn(async () => ({
			conversations: [
				{
					id: CONVERSATION_ID,
					image_count: 2,
					job_count: 2,
					latest_job_id: JOB_ID,
					title: '未来主义海边美术馆'
				}
			],
			nextCursor: 'next_conversation_cursor'
		})),
		openAdminImage: vi.fn(async () => ({
			image: authorizedImage(FOREIGN_USER_ID),
			stream: Readable.from(Buffer.from('png'))
		})),
		openOwnedImage: vi.fn(async (_imageId: string, userId: string) => ({
			image: authorizedImage(userId),
			stream: Readable.from(Buffer.from('png'))
		}))
	};
}

type HistoryServiceMock = ReturnType<typeof serviceFixture>;
let service: HistoryServiceMock;

interface RetryRouteResult {
	readonly disposition: 'created' | 'replayed';
	readonly job: {
		readonly conversationId: string;
		readonly createdAt: Date;
		readonly id: string;
		readonly reservationBytes: number;
		readonly status: 'queued';
	};
}

function submissionServiceFixture() {
	const result = async (): Promise<RetryRouteResult> => ({
		disposition: 'created' as const,
		job: {
			conversationId: CONVERSATION_ID,
			createdAt: new Date('2026-07-17T12:00:00.123Z'),
			id: '99999999-9999-4999-8999-999999999999',
			reservationBytes: 8_388_608,
			status: 'queued' as const
		}
	});
	return {
		regenerate: vi.fn(result),
		retry: vi.fn(result)
	};
}

type SubmissionServiceMock = ReturnType<typeof submissionServiceFixture>;
let submissionService: SubmissionServiceMock;

function locals(auth: RequestAuth = authenticated()) {
	return { auth, requestId: 'req_history_route' };
}

function routeUrl(path: string, query = ''): URL {
	return new URL(`${APP_ORIGIN}${path}${query}`);
}

function readEvent(input: {
	auth?: RequestAuth;
	headers?: Record<string, string>;
	params?: Record<string, string>;
	path: string;
	query?: string;
}) {
	const url = routeUrl(input.path, input.query);
	return {
		locals: locals(input.auth),
		params: input.params ?? {},
		request: new Request(url, { headers: input.headers }),
		url
	};
}

function mutationEvent(input: {
	auth?: RequestAuth;
	body?: string;
	headers?: Record<string, string>;
	method: 'DELETE' | 'POST';
	params?: Record<string, string>;
	path: string;
	query?: string;
}) {
	const url = routeUrl(input.path, input.query);
	const headers = new Headers({
		'Content-Length': input.body === undefined ? '0' : String(Buffer.byteLength(input.body)),
		Origin: APP_ORIGIN,
		'X-CSRF-Token': CSRF_TOKEN,
		...input.headers
	});
	if (input.body !== undefined && !headers.has('Content-Type')) {
		headers.set('Content-Type', 'application/json');
	}
	return {
		locals: locals(input.auth),
		params: input.params ?? {},
		request: new Request(url, {
			body: input.body,
			headers,
			method: input.method
		}),
		url
	};
}

function streamedMutationEvent(input: {
	auth?: RequestAuth;
	chunks: readonly string[];
	method: 'DELETE' | 'POST';
	params?: Record<string, string>;
	path: string;
}) {
	const url = routeUrl(input.path);
	const encoder = new TextEncoder();
	const chunks = input.chunks.map((chunk) => encoder.encode(chunk));
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		}
	});
	const headers = new Headers({
		'Content-Type': 'application/json',
		Origin: APP_ORIGIN,
		'X-CSRF-Token': CSRF_TOKEN
	});
	return {
		locals: locals(input.auth),
		params: input.params ?? {},
		request: new Request(url, {
			body,
			duplex: 'half',
			headers,
			method: input.method
		} as RequestInit & { duplex: 'half' }),
		url
	};
}

async function expectError(response: Response, status: number, code: string): Promise<void> {
	expect(response.status).toBe(status);
	expect(response.headers.get('Cache-Control')).toBe('no-store');
	expect(await response.json()).toMatchObject({ error: { code, request_id: 'req_history_route' } });
}

beforeEach(() => {
	service = serviceFixture();
	submissionService = submissionServiceFixture();
	runtimeMocks.getImageHistoryRuntime.mockReset();
	runtimeMocks.getImageHistoryRuntime.mockReturnValue({ service });
	submissionRuntimeMocks.getJobSubmissionRuntime.mockReset();
	submissionRuntimeMocks.getJobSubmissionRuntime.mockReturnValue({ service: submissionService });
	configMocks.getConfig.mockReset();
	configMocks.getConfig.mockReturnValue({ appOrigin: APP_ORIGIN });
});

describe('POST /api/v1/jobs/{job_id}/retry', () => {
	it.each([
		['created', 202],
		['replayed', 200]
	] as const)('returns a %s retry with status %i', async (disposition, status) => {
			submissionService.retry.mockResolvedValueOnce({
				disposition,
				job: {
					conversationId: CONVERSATION_ID,
					createdAt: new Date('2026-07-17T12:00:00.123Z'),
				id: '99999999-9999-4999-8999-999999999999',
				reservationBytes: 8_388_608,
				status: 'queued'
			}
		});
		const response = await retryJob(
			mutationEvent({
				headers: { 'Idempotency-Key': IDEMPOTENCY_KEY },
				method: 'POST',
				params: { job_id: JOB_ID },
				path: `/api/v1/jobs/${JOB_ID}/retry`
			}) as never
		);

		expect(response.status).toBe(status);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
			expect(await response.json()).toEqual({
				job: {
					conversation_id: CONVERSATION_ID,
					created_at: '2026-07-17T12:00:00.123Z',
				id: '99999999-9999-4999-8999-999999999999',
				reserved_bytes: 8_388_608,
				status: 'queued'
			},
			poll_after_ms: 1500
		});
		expect(submissionService.retry).toHaveBeenCalledWith({
			idempotencyKey: IDEMPOTENCY_KEY,
			identity: { newApiUserId: 7, userId: USER_ID },
			requestId: 'req_history_route',
			sourceJobId: JOB_ID
		});
	});

	it.each([
		undefined,
		'',
		'not-a-uuid',
		'44444444-4444-0444-8444-444444444444',
		'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'
	])(
		'rejects a missing or non-canonical idempotency key %s',
		async (idempotencyKey) => {
			const response = await retryJob(
				mutationEvent({
					headers: idempotencyKey === undefined ? {} : { 'Idempotency-Key': idempotencyKey },
					method: 'POST',
					params: { job_id: JOB_ID },
					path: `/api/v1/jobs/${JOB_ID}/retry`
				}) as never
			);

			await expectError(response, 400, 'INVALID_REQUEST');
			expect(submissionService.retry).not.toHaveBeenCalled();
		}
	);

	it('rejects a non-canonical source job ID before service access', async () => {
		const response = await retryJob(
			mutationEvent({
				headers: { 'Idempotency-Key': IDEMPOTENCY_KEY },
				method: 'POST',
				params: { job_id: 'not-a-uuid' },
				path: '/api/v1/jobs/not-a-uuid/retry'
			}) as never
		);

		await expectError(response, 400, 'INVALID_REQUEST');
		expect(submissionService.retry).not.toHaveBeenCalled();
	});

	it.each([
		['declared body', () => mutationEvent({ body: '{}', headers: { 'Content-Length': '0', 'Idempotency-Key': IDEMPOTENCY_KEY }, method: 'POST', params: { job_id: JOB_ID }, path: `/api/v1/jobs/${JOB_ID}/retry` })],
		['chunked body', () => streamedMutationEvent({ chunks: ['{}'], method: 'POST', params: { job_id: JOB_ID }, path: `/api/v1/jobs/${JOB_ID}/retry` })],
		['query parameters', () => mutationEvent({ headers: { 'Idempotency-Key': IDEMPOTENCY_KEY }, method: 'POST', params: { job_id: JOB_ID }, path: `/api/v1/jobs/${JOB_ID}/retry`, query: '?force=1&force=1' })]
	] as const)('rejects %s before retry admission', async (_name, event) => {
		const requestEvent = event();
		if (_name === 'chunked body') requestEvent.request.headers.set('Idempotency-Key', IDEMPOTENCY_KEY);
		const response = await retryJob(requestEvent as never);

		await expectError(response, 400, 'INVALID_REQUEST');
		expect(submissionService.retry).not.toHaveBeenCalled();
	});

	it.each([
		['RESOURCE_NOT_FOUND', 404],
		['INVALID_JOB_STATE', 409],
		['RETRY_INPUTS_UNAVAILABLE', 409]
	] as const)('preserves the non-enumerable or conflict response for %s', async (code, status) => {
		submissionService.retry.mockRejectedValueOnce(new AppError(code, 'internal detail', status));
		const response = await retryJob(
			mutationEvent({
				headers: { 'Idempotency-Key': IDEMPOTENCY_KEY },
				method: 'POST',
				params: { job_id: JOB_ID },
				path: `/api/v1/jobs/${JOB_ID}/retry`
			}) as never
		);

		await expectError(response, status, code);
	});
});

describe('POST /api/v1/jobs/{job_id}/regenerate', () => {
	it.each([
		['created', 202],
		['replayed', 200]
	] as const)('returns a %s regenerated job with status %i', async (disposition, status) => {
			submissionService.regenerate.mockResolvedValueOnce({
				disposition,
				job: {
					conversationId: CONVERSATION_ID,
					createdAt: new Date('2026-07-17T12:00:00.123Z'),
				id: '99999999-9999-4999-8999-999999999999',
				reservationBytes: 8_388_608,
				status: 'queued'
			}
		});
		const response = await regenerateJob(
			mutationEvent({
				headers: { 'Idempotency-Key': IDEMPOTENCY_KEY },
				method: 'POST',
				params: { job_id: JOB_ID },
				path: `/api/v1/jobs/${JOB_ID}/regenerate`
			}) as never
		);

		expect(response.status).toBe(status);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
			expect(await response.json()).toEqual({
				job: {
					conversation_id: CONVERSATION_ID,
					created_at: '2026-07-17T12:00:00.123Z',
				id: '99999999-9999-4999-8999-999999999999',
				reserved_bytes: 8_388_608,
				status: 'queued'
			},
			poll_after_ms: 1500
		});
		expect(submissionService.regenerate).toHaveBeenCalledWith({
			idempotencyKey: IDEMPOTENCY_KEY,
			identity: { newApiUserId: 7, userId: USER_ID },
			requestId: 'req_history_route',
			sourceJobId: JOB_ID
		});
	});

	it('preserves the succeeded-source state conflict without attempting another operation', async () => {
		submissionService.regenerate.mockRejectedValueOnce(
			new AppError('INVALID_JOB_STATE', 'internal detail', 409)
		);
		const response = await regenerateJob(
			mutationEvent({
				headers: { 'Idempotency-Key': IDEMPOTENCY_KEY },
				method: 'POST',
				params: { job_id: JOB_ID },
				path: `/api/v1/jobs/${JOB_ID}/regenerate`
			}) as never
		);

		await expectError(response, 409, 'INVALID_JOB_STATE');
		expect(submissionService.retry).not.toHaveBeenCalled();
	});

	it('rejects missing idempotency, query parameters, and a non-empty body before service access', async () => {
		for (const event of [
			mutationEvent({
				method: 'POST',
				params: { job_id: JOB_ID },
				path: `/api/v1/jobs/${JOB_ID}/regenerate`
			}),
			mutationEvent({
				headers: { 'Idempotency-Key': IDEMPOTENCY_KEY },
				method: 'POST',
				params: { job_id: JOB_ID },
				path: `/api/v1/jobs/${JOB_ID}/regenerate`,
				query: '?force=1'
			}),
			mutationEvent({
				body: '{}',
				headers: { 'Idempotency-Key': IDEMPOTENCY_KEY },
				method: 'POST',
				params: { job_id: JOB_ID },
				path: `/api/v1/jobs/${JOB_ID}/regenerate`
			})
		]) {
			await expectError(await regenerateJob(event as never), 400, 'INVALID_REQUEST');
		}
		expect(submissionService.regenerate).not.toHaveBeenCalled();
	});
});

describe('GET /api/v1/jobs', () => {
	it.each([
		['USER', 1 as const, USER_ID],
		['ADMIN', 10 as const, ADMIN_ID]
	])('lists only the authenticated %s history with canonical filters', async (_name, role, userId) => {
		const response = await listJobs(
			readEvent({
				auth: authenticated(role),
				path: '/api/v1/jobs',
				query: '?cursor=cursor_1&limit=100&status=succeeded'
			}) as never
		);

		expect(response.status).toBe(200);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(await response.json()).toEqual({
			jobs: [{ id: JOB_ID, status: 'succeeded', title: '未来主义海边美术馆' }],
			next_cursor: 'next_cursor'
		});
		expect(service.list).toHaveBeenCalledWith({
			cursor: 'cursor_1',
			limit: 100,
			status: 'succeeded',
			userId
		});
	});

	it.each([
		['?limit=1&limit=2'],
		['?status=queued&status=succeeded'],
		['?cursor=a&cursor=b'],
		['?user_id=' + FOREIGN_USER_ID],
		['?limit=01'],
		['?limit=101'],
		['?status=deleted']
	])('rejects ambiguous or non-canonical query %s before lookup', async (query) => {
		const response = await listJobs(readEvent({ path: '/api/v1/jobs', query }) as never);

		await expectError(response, 400, 'INVALID_REQUEST');
		expect(service.list).not.toHaveBeenCalled();
	});
});

describe('conversation history routes', () => {
	it('lists one history record per authenticated conversation', async () => {
		const response = await listConversations(
			readEvent({
				path: '/api/v1/conversations',
				query: '?cursor=conversation_cursor&limit=30'
			}) as never
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			conversations: [
				{
					id: CONVERSATION_ID,
					image_count: 2,
					job_count: 2,
					latest_job_id: JOB_ID,
					title: '未来主义海边美术馆'
				}
			],
			next_cursor: 'next_conversation_cursor'
		});
		expect(service.listConversations).toHaveBeenCalledWith({
			cursor: 'conversation_cursor',
			limit: 30,
			userId: USER_ID
		});
	});

	it('loads every ordered turn from one owner-scoped conversation', async () => {
		const response = await getConversation(
			readEvent({
				params: { conversation_id: CONVERSATION_ID },
				path: `/api/v1/conversations/${CONVERSATION_ID}`
			}) as never
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			conversation: { id: CONVERSATION_ID, jobs: [{ id: JOB_ID }] }
		});
		expect(service.getConversation).toHaveBeenCalledWith(CONVERSATION_ID, USER_ID);
	});

	it('deletes the complete conversation with owner CSRF binding', async () => {
		const response = await deleteConversation(
			mutationEvent({
				method: 'DELETE',
				params: { conversation_id: CONVERSATION_ID },
				path: `/api/v1/conversations/${CONVERSATION_ID}`
			}) as never
		);

		expect(response.status).toBe(202);
		expect(await response.json()).toEqual({
			deletion: { pending_files: 4, status: 'pending' }
		});
		expect(service.deleteConversation).toHaveBeenCalledWith({
			conversationId: CONVERSATION_ID,
			requestId: 'req_history_route',
			userId: USER_ID
		});
	});

	it.each(['?limit=0', '?limit=01', '?status=succeeded', '?limit=1&limit=2'])(
		'rejects invalid conversation list query %s before lookup',
		async (query) => {
			const response = await listConversations(
				readEvent({ path: '/api/v1/conversations', query }) as never
			);
			await expectError(response, 400, 'INVALID_REQUEST');
			expect(service.listConversations).not.toHaveBeenCalled();
		}
	);
});

describe('GET /api/v1/jobs/{job_id}', () => {
	it.each([
		['USER', 1 as const, USER_ID],
		['ADMIN', 10 as const, ADMIN_ID]
	])('scopes the %s lookup to its own user ID', async (_name, role, userId) => {
		const response = await getJob(
			readEvent({
				auth: authenticated(role),
				params: { job_id: JOB_ID },
				path: `/api/v1/jobs/${JOB_ID}`
			}) as never
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			job: { id: JOB_ID, images: [], status: 'succeeded' }
		});
		expect(service.get).toHaveBeenCalledWith(JOB_ID, userId);
	});

	it('returns the same non-enumerable 404 for a foreign job', async () => {
		service.get.mockRejectedValueOnce(new AppError('RESOURCE_NOT_FOUND', 'foreign owner', 404));
		const response = await getJob(
			readEvent({ params: { job_id: JOB_ID }, path: `/api/v1/jobs/${JOB_ID}` }) as never
		);

		await expectError(response, 404, 'RESOURCE_NOT_FOUND');
		expect(service.get).toHaveBeenCalledWith(JOB_ID, USER_ID);
	});

	it('rejects query parameters, including repeated owner hints, before lookup', async () => {
		const response = await getJob(
			readEvent({
				params: { job_id: JOB_ID },
				path: `/api/v1/jobs/${JOB_ID}`,
				query: `?user_id=${USER_ID}&user_id=${FOREIGN_USER_ID}`
			}) as never
		);

		await expectError(response, 400, 'INVALID_REQUEST');
		expect(service.get).not.toHaveBeenCalled();
	});
});

describe('POST /api/v1/jobs/{job_id}/cancel', () => {
	it('accepts an explicit zero-length USER request and reports queued cancellation', async () => {
		const event = mutationEvent({
			method: 'POST',
			params: { job_id: JOB_ID },
			path: `/api/v1/jobs/${JOB_ID}/cancel`
		});
		const response = await cancelJob(event as never);

		expect(event.request.headers.get('Content-Length')).toBe('0');
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ job: { may_be_billed: false, status: 'cancelled' } });
		expect(service.cancel).toHaveBeenCalledWith(JOB_ID, USER_ID);
	});

	it('allows ADMIN to cancel only in its own user scope and surfaces processing uncertainty', async () => {
		service.cancel.mockResolvedValueOnce({ kind: 'requested', mayBeBilled: true, status: 'processing' });
		const response = await cancelJob(
			mutationEvent({
				auth: authenticated(10),
				method: 'POST',
				params: { job_id: JOB_ID },
				path: `/api/v1/jobs/${JOB_ID}/cancel`
			}) as never
		);

		expect(response.status).toBe(202);
		expect(await response.json()).toEqual({ job: { may_be_billed: true, status: 'processing' } });
		expect(service.cancel).toHaveBeenCalledWith(JOB_ID, ADMIN_ID);
	});

	it.each(['1', '00', 'garbage'])('rejects non-zero or non-canonical Content-Length %s', async (length) => {
		const response = await cancelJob(
			mutationEvent({
				headers: { 'Content-Length': length },
				method: 'POST',
				params: { job_id: JOB_ID },
				path: `/api/v1/jobs/${JOB_ID}/cancel`
			}) as never
		);

		await expectError(response, 400, 'INVALID_REQUEST');
		expect(service.cancel).not.toHaveBeenCalled();
	});

	it('rejects a non-empty chunked body without trusting Content-Length', async () => {
		const event = streamedMutationEvent({
			chunks: ['{}'],
			method: 'POST',
			params: { job_id: JOB_ID },
			path: `/api/v1/jobs/${JOB_ID}/cancel`
		});
		expect(event.request.headers.has('Content-Length')).toBe(false);

		const response = await cancelJob(event as never);

		await expectError(response, 400, 'INVALID_REQUEST');
		expect(service.cancel).not.toHaveBeenCalled();
	});

	it('rejects repeated query parameters before cancellation', async () => {
		const response = await cancelJob(
			mutationEvent({
				method: 'POST',
				params: { job_id: JOB_ID },
				path: `/api/v1/jobs/${JOB_ID}/cancel`,
				query: '?force=1&force=1'
			}) as never
		);

		await expectError(response, 400, 'INVALID_REQUEST');
		expect(service.cancel).not.toHaveBeenCalled();
	});
});

describe('DELETE /api/v1/jobs/{job_id}', () => {
	it.each([
		['USER', 1 as const, USER_ID],
		['ADMIN', 10 as const, ADMIN_ID]
	])('requests an asynchronous deletion in the authenticated %s scope', async (_name, role, userId) => {
		const response = await deleteJob(
			mutationEvent({
				auth: authenticated(role),
				method: 'DELETE',
				params: { job_id: JOB_ID },
				path: `/api/v1/jobs/${JOB_ID}`
			}) as never
		);

		expect(response.status).toBe(202);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(await response.json()).toEqual({ deletion: { pending_files: 2, status: 'pending' } });
		expect(service.deleteJob).toHaveBeenCalledWith({
			jobId: JOB_ID,
			requestId: 'req_history_route',
			userId
		});
	});

	it('does not disclose whether a foreign job exists', async () => {
		service.deleteJob.mockRejectedValueOnce(new AppError('RESOURCE_NOT_FOUND', 'foreign owner', 404));
		const response = await deleteJob(
			mutationEvent({
				method: 'DELETE',
				params: { job_id: JOB_ID },
				path: `/api/v1/jobs/${JOB_ID}`
			}) as never
		);

		await expectError(response, 404, 'RESOURCE_NOT_FOUND');
		expect(service.deleteJob).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }));
	});

	it('rejects any query parameters before requesting deletion', async () => {
		const response = await deleteJob(
			mutationEvent({
				method: 'DELETE',
				params: { job_id: JOB_ID },
				path: `/api/v1/jobs/${JOB_ID}`,
				query: '?confirm=1&confirm=1'
			}) as never
		);

		await expectError(response, 400, 'INVALID_REQUEST');
		expect(service.deleteJob).not.toHaveBeenCalled();
	});

	it('rejects a non-empty chunked body before deleting a job', async () => {
		const response = await deleteJob(
			streamedMutationEvent({
				chunks: ['{}'],
				method: 'DELETE',
				params: { job_id: JOB_ID },
				path: `/api/v1/jobs/${JOB_ID}`
			}) as never
		);

		await expectError(response, 400, 'INVALID_REQUEST');
		expect(service.deleteJob).not.toHaveBeenCalled();
	});
});

describe('GET /api/v1/images/{image_id}/content', () => {
	it.each([
		['USER', 1 as const, USER_ID],
		['ADMIN', 10 as const, ADMIN_ID]
	])('streams only the authenticated %s image scope', async (_name, role, userId) => {
		const response = await getImage(
			readEvent({
				auth: authenticated(role),
				params: { image_id: IMAGE_ID },
				path: `/api/v1/images/${IMAGE_ID}/content`,
				query: '?download=1'
			}) as never
		);

		expect(response.status).toBe(200);
		expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
		expect(response.headers.get('Content-Disposition')).toBe(
			`attachment; filename="image-${IMAGE_ID}.png"`
		);
		expect(response.headers.get('Content-Length')).toBe('3');
		expect(response.headers.get('Content-Type')).toBe('image/png');
		expect(response.headers.get('ETag')).toBe(`"${SHA256}"`);
		expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
		expect(Buffer.from(await response.arrayBuffer()).toString()).toBe('png');
		expect(service.openOwnedImage).toHaveBeenCalledWith(IMAGE_ID, userId);
		expect(JSON.stringify([...response.headers])).not.toContain('users/');
	});

	it('uses weak comparison for If-None-Match and destroys the opened stream on 304', async () => {
		const stream = Readable.from(Buffer.from('png'));
		service.openOwnedImage.mockResolvedValueOnce({ image: authorizedImage(), stream });
		const response = await getImage(
			readEvent({
			headers: { 'If-None-Match': `"other", W/"${SHA256}"` },
				params: { image_id: IMAGE_ID },
				path: `/api/v1/images/${IMAGE_ID}/content`
			}) as never
		);

		expect(response.status).toBe(304);
		expect(response.headers.get('ETag')).toBe(`"${SHA256}"`);
		expect(response.headers.get('Content-Length')).toBeNull();
		expect(await response.text()).toBe('');
		expect(stream.destroyed).toBe(true);
	});

	it('returns an owner-independent 404 for a foreign image', async () => {
		service.openOwnedImage.mockRejectedValueOnce(
			new AppError('RESOURCE_NOT_FOUND', 'foreign path /private/image.png', 404)
		);
		const response = await getImage(
			readEvent({
				params: { image_id: IMAGE_ID },
				path: `/api/v1/images/${IMAGE_ID}/content`
			}) as never
		);

		await expectError(response, 404, 'RESOURCE_NOT_FOUND');
		expect(service.openOwnedImage).toHaveBeenCalledWith(IMAGE_ID, USER_ID);
	});

	it('does not let ADMIN bypass the audited permit flow through the ordinary image route', async () => {
		service.openOwnedImage.mockRejectedValueOnce(
			new AppError('RESOURCE_NOT_FOUND', 'another user owns this image', 404)
		);
		const response = await getImage(
			readEvent({
				auth: authenticated(10),
				params: { image_id: IMAGE_ID },
				path: `/api/v1/images/${IMAGE_ID}/content`
			}) as never
		);

		await expectError(response, 404, 'RESOURCE_NOT_FOUND');
		expect(service.openOwnedImage).toHaveBeenCalledWith(IMAGE_ID, ADMIN_ID);
		expect(service.openAdminImage).not.toHaveBeenCalled();
	});

	it.each([
		['?download=1&download=1'],
		['?download=0'],
		[`?user_id=${FOREIGN_USER_ID}`]
	])('rejects ambiguous or unsupported content query %s', async (query) => {
		const response = await getImage(
			readEvent({
				params: { image_id: IMAGE_ID },
				path: `/api/v1/images/${IMAGE_ID}/content`,
				query
			}) as never
		);

		await expectError(response, 400, 'INVALID_REQUEST');
		expect(service.openOwnedImage).not.toHaveBeenCalled();
	});
});

describe('DELETE /api/v1/images/{image_id}', () => {
	it.each([
		['USER', 1 as const, USER_ID],
		['ADMIN', 10 as const, ADMIN_ID]
	])('marks only the authenticated %s image for deletion', async (_name, role, userId) => {
		const response = await deleteImage(
			mutationEvent({
				auth: authenticated(role),
				method: 'DELETE',
				params: { image_id: IMAGE_ID },
				path: `/api/v1/images/${IMAGE_ID}`
			}) as never
		);

		expect(response.status).toBe(202);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(await response.text()).toBe('');
		expect(service.deleteImage).toHaveBeenCalledWith({
			imageId: IMAGE_ID,
			requestId: 'req_history_route',
			userId
		});
	});

	it('does not disclose whether a foreign image exists', async () => {
		service.deleteImage.mockRejectedValueOnce(new AppError('RESOURCE_NOT_FOUND', 'foreign owner', 404));
		const response = await deleteImage(
			mutationEvent({
				method: 'DELETE',
				params: { image_id: IMAGE_ID },
				path: `/api/v1/images/${IMAGE_ID}`
			}) as never
		);

		await expectError(response, 404, 'RESOURCE_NOT_FOUND');
		expect(service.deleteImage).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }));
	});

	it('rejects repeated query parameters before requesting deletion', async () => {
		const response = await deleteImage(
			mutationEvent({
				method: 'DELETE',
				params: { image_id: IMAGE_ID },
				path: `/api/v1/images/${IMAGE_ID}`,
				query: '?confirm=1&confirm=1'
			}) as never
		);

		await expectError(response, 400, 'INVALID_REQUEST');
		expect(service.deleteImage).not.toHaveBeenCalled();
	});

	it('rejects a non-empty chunked body before deleting an image', async () => {
		const response = await deleteImage(
			streamedMutationEvent({
				chunks: ['x'],
				method: 'DELETE',
				params: { image_id: IMAGE_ID },
				path: `/api/v1/images/${IMAGE_ID}`
			}) as never
		);

		await expectError(response, 400, 'INVALID_REQUEST');
		expect(service.deleteImage).not.toHaveBeenCalled();
	});
});

describe('user-route authentication and CSRF boundaries', () => {
	it.each([
		['job list', (auth: RequestAuth) => listJobs(readEvent({ auth, path: '/api/v1/jobs' }) as never)],
		[
			'job detail',
			(auth: RequestAuth) =>
				getJob(
					readEvent({ auth, params: { job_id: JOB_ID }, path: `/api/v1/jobs/${JOB_ID}` }) as never
				)
		],
		[
			'job cancellation',
			(auth: RequestAuth) =>
				cancelJob(
					mutationEvent({
						auth,
						method: 'POST',
						params: { job_id: JOB_ID },
						path: `/api/v1/jobs/${JOB_ID}/cancel`
					}) as never
				)
		],
		[
			'job retry',
			(auth: RequestAuth) =>
				retryJob(
					mutationEvent({
						auth,
						headers: { 'Idempotency-Key': IDEMPOTENCY_KEY },
						method: 'POST',
						params: { job_id: JOB_ID },
						path: `/api/v1/jobs/${JOB_ID}/retry`
					}) as never
				)
		],
		[
			'job regeneration',
			(auth: RequestAuth) =>
				regenerateJob(
					mutationEvent({
						auth,
						headers: { 'Idempotency-Key': IDEMPOTENCY_KEY },
						method: 'POST',
						params: { job_id: JOB_ID },
						path: `/api/v1/jobs/${JOB_ID}/regenerate`
					}) as never
				)
		],
		[
			'job deletion',
			(auth: RequestAuth) =>
				deleteJob(
					mutationEvent({
						auth,
						method: 'DELETE',
						params: { job_id: JOB_ID },
						path: `/api/v1/jobs/${JOB_ID}`
					}) as never
				)
		],
		[
			'image content',
			(auth: RequestAuth) =>
				getImage(
					readEvent({
						auth,
						params: { image_id: IMAGE_ID },
						path: `/api/v1/images/${IMAGE_ID}/content`
					}) as never
				)
		],
		[
			'image deletion',
			(auth: RequestAuth) =>
				deleteImage(
					mutationEvent({
						auth,
						method: 'DELETE',
						params: { image_id: IMAGE_ID },
						path: `/api/v1/images/${IMAGE_ID}`
					}) as never
				)
		]
	])('%s fails closed before service access for anonymous and unavailable auth', async (_name, call) => {
		await expectError(await call({ clearCookie: false, kind: 'anonymous' }), 401, 'AUTHENTICATION_REQUIRED');
		await expectError(await call({ kind: 'unavailable' }), 503, 'AUTH_SERVICE_UNAVAILABLE');
	});

	it.each([
		[
			'job cancellation',
			(headers: Record<string, string>) =>
				cancelJob(
					mutationEvent({
						headers,
						method: 'POST',
						params: { job_id: JOB_ID },
						path: `/api/v1/jobs/${JOB_ID}/cancel`
					}) as never
				),
			() => service.cancel
		],
		[
			'job retry',
			(headers: Record<string, string>) =>
				retryJob(
					mutationEvent({
						headers: { 'Idempotency-Key': IDEMPOTENCY_KEY, ...headers },
						method: 'POST',
						params: { job_id: JOB_ID },
						path: `/api/v1/jobs/${JOB_ID}/retry`
					}) as never
				),
			() => submissionService.retry
		],
		[
			'job regeneration',
			(headers: Record<string, string>) =>
				regenerateJob(
					mutationEvent({
						headers: { 'Idempotency-Key': IDEMPOTENCY_KEY, ...headers },
						method: 'POST',
						params: { job_id: JOB_ID },
						path: `/api/v1/jobs/${JOB_ID}/regenerate`
					}) as never
				),
			() => submissionService.regenerate
		],
		[
			'job deletion',
			(headers: Record<string, string>) =>
				deleteJob(
					mutationEvent({
						headers,
						method: 'DELETE',
						params: { job_id: JOB_ID },
						path: `/api/v1/jobs/${JOB_ID}`
					}) as never
				),
			() => service.deleteJob
		],
		[
			'image deletion',
			(headers: Record<string, string>) =>
				deleteImage(
					mutationEvent({
						headers,
						method: 'DELETE',
						params: { image_id: IMAGE_ID },
						path: `/api/v1/images/${IMAGE_ID}`
					}) as never
				),
			() => service.deleteImage
		]
	])('%s rejects a foreign Origin and invalid CSRF token', async (_name, call, operation) => {
		await expectError(await call({ Origin: 'https://attacker.example' }), 403, 'CSRF_REJECTED');
		await expectError(await call({ 'X-CSRF-Token': 'd'.repeat(43) }), 403, 'CSRF_REJECTED');
		expect(operation()).not.toHaveBeenCalled();
	});
});

describe('POST /api/v1/admin/images/{image_id}/access', () => {
	const validBody = JSON.stringify({ confirm: true, reason: '  inspect corrupt output  ' });

	it('allows ADMIN to create an audited, short-lived permit', async () => {
		const response = await createAdminPermit(
			mutationEvent({
				auth: authenticated(10),
				body: validBody,
				method: 'POST',
				params: { image_id: IMAGE_ID },
				path: `/api/v1/admin/images/${IMAGE_ID}/access`
			}) as never
		);

		expect(response.status).toBe(201);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(await response.json()).toEqual({
			expires_at: '2026-07-17T12:01:00.000Z',
			permit: PERMIT
		});
		expect(service.createAdminImagePermit).toHaveBeenCalledWith({
			adminId: ADMIN_ID,
			imageId: IMAGE_ID,
			reason: 'inspect corrupt output',
			requestId: 'req_history_route'
		});
	});

	it.each([
		['anonymous', { clearCookie: false, kind: 'anonymous' } as RequestAuth, 401, 'AUTHENTICATION_REQUIRED'],
		['USER', authenticated(1), 403, 'FORBIDDEN']
	])('denies %s before parsing the permit request', async (_name, auth, status, code) => {
		const response = await createAdminPermit(
			mutationEvent({
				auth,
				body: validBody,
				method: 'POST',
				params: { image_id: IMAGE_ID },
				path: `/api/v1/admin/images/${IMAGE_ID}/access`
			}) as never
		);

		await expectError(response, status, code);
		expect(service.createAdminImagePermit).not.toHaveBeenCalled();
	});

	it('rejects an oversized chunked JSON body after the bounded read', async () => {
		const event = streamedMutationEvent({
			auth: authenticated(10),
			chunks: [' '.repeat(4_096), 'x'],
			method: 'POST',
			params: { image_id: IMAGE_ID },
			path: `/api/v1/admin/images/${IMAGE_ID}/access`
		});
		expect(event.request.headers.has('Content-Length')).toBe(false);

		const response = await createAdminPermit(event as never);

		await expectError(response, 400, 'INVALID_REQUEST');
		expect(service.createAdminImagePermit).not.toHaveBeenCalled();
	});

	it.each([
		['missing confirmation', JSON.stringify({ reason: 'inspect' }), undefined],
		['false confirmation', JSON.stringify({ confirm: false, reason: 'inspect' }), undefined],
		['empty reason', JSON.stringify({ confirm: true, reason: '   ' }), undefined],
		[
			'caller-supplied actor',
			JSON.stringify({ admin_id: USER_ID, confirm: true, reason: 'inspect' }),
			undefined
		],
		['malformed JSON', '{', undefined],
		[
			'sensitive reason',
			JSON.stringify({ confirm: true, reason: 'Bearer sk-live-secret-1234567890' }),
			undefined
		],
		['zero-length body', undefined, { 'Content-Length': '0' }],
		['oversized declared body', validBody, { 'Content-Length': '4097' }],
		['non-canonical declared body', validBody, { 'Content-Length': '12x' }]
	])('rejects %s before creating a permit', async (_name, body, headers) => {
		const response = await createAdminPermit(
			mutationEvent({
				auth: authenticated(10),
				body,
				headers,
				method: 'POST',
				params: { image_id: IMAGE_ID },
				path: `/api/v1/admin/images/${IMAGE_ID}/access`
			}) as never
		);

		await expectError(response, 400, 'INVALID_REQUEST');
		expect(service.createAdminImagePermit).not.toHaveBeenCalled();
	});

	it('enforces CSRF and rejects repeated query parameters before permit creation', async () => {
		for (const event of [
			mutationEvent({
				auth: authenticated(10),
				body: validBody,
				headers: { Origin: 'https://attacker.example' },
				method: 'POST',
				params: { image_id: IMAGE_ID },
				path: `/api/v1/admin/images/${IMAGE_ID}/access`
			}),
			mutationEvent({
				auth: authenticated(10),
				body: validBody,
				headers: { 'X-CSRF-Token': 'd'.repeat(43) },
				method: 'POST',
				params: { image_id: IMAGE_ID },
				path: `/api/v1/admin/images/${IMAGE_ID}/access`
			})
		]) {
			await expectError(await createAdminPermit(event as never), 403, 'CSRF_REJECTED');
		}
		const queryResponse = await createAdminPermit(
			mutationEvent({
				auth: authenticated(10),
				body: validBody,
				method: 'POST',
				params: { image_id: IMAGE_ID },
				path: `/api/v1/admin/images/${IMAGE_ID}/access`,
				query: '?confirm=1&confirm=1'
			}) as never
		);
		await expectError(queryResponse, 400, 'INVALID_REQUEST');
		expect(service.createAdminImagePermit).not.toHaveBeenCalled();
	});

	it('returns a non-enumerable 404 when the target image does not exist', async () => {
		service.createAdminImagePermit.mockRejectedValueOnce(
			new AppError('RESOURCE_NOT_FOUND', 'private storage path', 404)
		);
		const response = await createAdminPermit(
			mutationEvent({
				auth: authenticated(10),
				body: validBody,
				method: 'POST',
				params: { image_id: IMAGE_ID },
				path: `/api/v1/admin/images/${IMAGE_ID}/access`
			}) as never
		);

		await expectError(response, 404, 'RESOURCE_NOT_FOUND');
	});
});

describe('GET /api/v1/admin/images/{image_id}/content', () => {
	it('rejects HEAD without consuming the one-time permit', async () => {
		const response = await headAdminImage({} as never);

		expect(response.status).toBe(405);
		expect(response.headers.get('Allow')).toBe('GET');
		expect(service.openAdminImage).not.toHaveBeenCalled();
	});

	it('requires ADMIN and passes the authenticated administrator/image binding to the service', async () => {
		const response = await getAdminImage(
			readEvent({
				auth: authenticated(10),
				params: { image_id: IMAGE_ID },
				path: `/api/v1/admin/images/${IMAGE_ID}/content`,
				query: `?permit=${PERMIT}`
			}) as never
		);

		expect(response.status).toBe(200);
		expect(response.headers.get('ETag')).toBe(`"${SHA256}"`);
		expect(Buffer.from(await response.arrayBuffer()).toString()).toBe('png');
		expect(service.openAdminImage).toHaveBeenCalledWith({
			adminId: ADMIN_ID,
			imageId: IMAGE_ID,
			permit: PERMIT
		});
	});

	it.each([
		['anonymous', { clearCookie: false, kind: 'anonymous' } as RequestAuth, 401, 'AUTHENTICATION_REQUIRED'],
		['USER', authenticated(1), 403, 'FORBIDDEN']
	])('denies %s before permit consumption', async (_name, auth, status, code) => {
		const response = await getAdminImage(
			readEvent({
				auth,
				params: { image_id: IMAGE_ID },
				path: `/api/v1/admin/images/${IMAGE_ID}/content`,
				query: `?permit=${PERMIT}`
			}) as never
		);

		await expectError(response, status, code);
		expect(service.openAdminImage).not.toHaveBeenCalled();
	});

	it.each([
		['missing permit', ''],
		['empty permit', '?permit='],
		['repeated permit', `?permit=${PERMIT}&permit=${PERMIT}`],
		['unexpected parameter', `?permit=${PERMIT}&image_id=${IMAGE_ID}`]
	])('rejects %s before permit consumption', async (_name, query) => {
		const response = await getAdminImage(
			readEvent({
				auth: authenticated(10),
				params: { image_id: IMAGE_ID },
				path: `/api/v1/admin/images/${IMAGE_ID}/content`,
				query
			}) as never
		);

		await expectError(response, 400, 'INVALID_REQUEST');
		expect(service.openAdminImage).not.toHaveBeenCalled();
	});

	it('fails closed when the permit is missing, expired, reused, or bound elsewhere', async () => {
		service.openAdminImage.mockRejectedValueOnce(new AppError('FORBIDDEN', 'permit mismatch', 403));
		const response = await getAdminImage(
			readEvent({
				auth: authenticated(10),
				params: { image_id: IMAGE_ID },
				path: `/api/v1/admin/images/${IMAGE_ID}/content`,
				query: `?permit=${PERMIT}`
			}) as never
		);

		await expectError(response, 403, 'FORBIDDEN');
	});
});
