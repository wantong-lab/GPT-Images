import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

import { requireCsrf } from '$lib/server/auth/csrf';
import { requireAuthenticated } from '$lib/server/auth/roles';
import { getConfig } from '$lib/server/config';
import { AppError, errorResponse } from '$lib/server/errors';
import { requireEmptyRequestBody } from '$lib/server/http/request-body';
import { getJobSubmissionRuntime } from '$lib/server/jobs/runtime';

const CANONICAL_UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const POST: RequestHandler = async ({ locals, params, request, url }) => {
	try {
		const auth = requireAuthenticated(locals.auth);
		const appOrigin = getConfig().appOrigin;
		if (!appOrigin) throw new AppError('AUTH_SERVICE_UNAVAILABLE', '身份服务暂时不可用。', 503);
		requireCsrf(request, appOrigin, auth.csrfToken);
		if ([...url.searchParams].length !== 0) {
			throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		}
		if (!CANONICAL_UUID.test(params.job_id)) {
			throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		}
		await requireEmptyRequestBody(request);
		const idempotencyKey = request.headers.get('Idempotency-Key');
		if (!idempotencyKey || !CANONICAL_UUID.test(idempotencyKey)) {
			throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		}
		const result = await getJobSubmissionRuntime().service.regenerate({
			idempotencyKey,
			identity: {
				newApiUserId: auth.user.newApiUserId,
				userId: auth.user.id
			},
			requestId: locals.requestId,
			sourceJobId: params.job_id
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
