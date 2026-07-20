import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

import { requireCsrf } from '$lib/server/auth/csrf';
import { requireAuthenticated } from '$lib/server/auth/roles';
import { getConfig } from '$lib/server/config';
import { AppError, errorResponse } from '$lib/server/errors';
import { IMAGE_JOB_STATUSES, type ImageJobStatus } from '$lib/server/jobs/history-repository';
import { getImageHistoryRuntime } from '$lib/server/jobs/history-runtime';
import { getJobSubmissionRuntime } from '$lib/server/jobs/runtime';

const IDEMPOTENCY_KEY =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function requireIdempotencyKey(request: Request): string {
	const value = request.headers.get('Idempotency-Key');
	if (!value || !IDEMPOTENCY_KEY.test(value)) {
		throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
	}
	return value;
}

function optionalConversationId(request: Request): string | undefined {
	const value = request.headers.get('X-Conversation-Id');
	if (value === null) return undefined;
	if (!IDEMPOTENCY_KEY.test(value)) {
		throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
	}
	return value;
}

function historyQuery(url: URL): {
	cursor?: string;
	limit?: number;
	status?: ImageJobStatus;
} {
	const allowed = new Set(['cursor', 'limit', 'status']);
	for (const key of url.searchParams.keys()) {
		if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) {
			throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		}
	}
	const cursor = url.searchParams.get('cursor') ?? undefined;
	const limitValue = url.searchParams.get('limit');
	let limit: number | undefined;
	if (limitValue !== null) {
		if (!/^(?:[1-9]|[1-9]\d|100)$/.test(limitValue)) {
			throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		}
		limit = Number(limitValue);
	}
	const statusValue = url.searchParams.get('status');
	if (statusValue !== null && !IMAGE_JOB_STATUSES.includes(statusValue as ImageJobStatus)) {
		throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
	}
	return {
		...(cursor === undefined ? {} : { cursor }),
		...(limit === undefined ? {} : { limit }),
		...(statusValue === null ? {} : { status: statusValue as ImageJobStatus })
	};
}

export const GET: RequestHandler = async ({ locals, url }) => {
	try {
		const auth = requireAuthenticated(locals.auth);
		const page = await getImageHistoryRuntime().service.list({
			...historyQuery(url),
			userId: auth.user.id
		});
		return json(
			{ jobs: page.jobs, next_cursor: page.nextCursor },
			{ headers: { 'Cache-Control': 'no-store' } }
		);
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};

export const POST: RequestHandler = async ({ locals, request, url }) => {
	try {
		const auth = requireAuthenticated(locals.auth);
		const appOrigin = getConfig().appOrigin;
		if (!appOrigin) {
			throw new AppError('AUTH_SERVICE_UNAVAILABLE', '身份服务暂时不可用。', 503);
		}
		requireCsrf(request, appOrigin, auth.csrfToken);
		if ([...url.searchParams].length !== 0) {
			throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		}
		const idempotencyKey = requireIdempotencyKey(request);
		const conversationId = optionalConversationId(request);
		const result = await getJobSubmissionRuntime().service.submit({
			conversationId,
			idempotencyKey,
			identity: {
				newApiUserId: auth.user.newApiUserId,
				userId: auth.user.id
			},
			request,
			requestId: locals.requestId
		});

		return json(
			{
				job: {
					conversation_id: result.job.conversationId,
					created_at: result.job.createdAt.toISOString(),
					id: result.job.id,
					reserved_bytes: result.job.reservationBytes,
					status: result.job.status
				},
				poll_after_ms: 1500
			},
			{
				headers: { 'Cache-Control': 'no-store' },
				status: result.disposition === 'created' ? 202 : 200
			}
		);
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};
