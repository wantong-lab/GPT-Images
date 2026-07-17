import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

import { requireCsrf } from '$lib/server/auth/csrf';
import { requireAuthenticated } from '$lib/server/auth/roles';
import { getConfig } from '$lib/server/config';
import { AppError, errorResponse } from '$lib/server/errors';
import { requireEmptyRequestBody } from '$lib/server/http/request-body';
import { getImageHistoryRuntime } from '$lib/server/jobs/history-runtime';

export const POST: RequestHandler = async ({ locals, params, request, url }) => {
	try {
		const auth = requireAuthenticated(locals.auth);
		const appOrigin = getConfig().appOrigin;
		if (!appOrigin) throw new AppError('AUTH_SERVICE_UNAVAILABLE', '身份服务暂时不可用。', 503);
		requireCsrf(request, appOrigin, auth.csrfToken);
		if ([...url.searchParams].length !== 0) {
			throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		}
		await requireEmptyRequestBody(request);
		const result = await getImageHistoryRuntime().service.cancel(params.job_id, auth.user.id);
		return json(
			{
				job: {
					may_be_billed: result.kind === 'requested',
					status: result.status
				}
			},
			{
				headers: { 'Cache-Control': 'no-store' },
				status: result.kind === 'requested' ? 202 : 200
			}
		);
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};
