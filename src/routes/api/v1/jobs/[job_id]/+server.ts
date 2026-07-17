import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

import { requireCsrf } from '$lib/server/auth/csrf';
import { requireAuthenticated } from '$lib/server/auth/roles';
import { getConfig } from '$lib/server/config';
import { AppError, errorResponse } from '$lib/server/errors';
import { requireEmptyRequestBody } from '$lib/server/http/request-body';
import { getImageHistoryRuntime } from '$lib/server/jobs/history-runtime';

function noQuery(url: URL): void {
	if ([...url.searchParams].length !== 0) {
		throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
	}
}

function requireMutationAuth(request: Request, csrfToken: string): void {
	const appOrigin = getConfig().appOrigin;
	if (!appOrigin) throw new AppError('AUTH_SERVICE_UNAVAILABLE', '身份服务暂时不可用。', 503);
	requireCsrf(request, appOrigin, csrfToken);
}

export const GET: RequestHandler = async ({ locals, params, url }) => {
	try {
		const auth = requireAuthenticated(locals.auth);
		noQuery(url);
		const job = await getImageHistoryRuntime().service.get(params.job_id, auth.user.id);
		return json({ job }, { headers: { 'Cache-Control': 'no-store' } });
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};

export const DELETE: RequestHandler = async ({ locals, params, request, url }) => {
	try {
		const auth = requireAuthenticated(locals.auth);
		requireMutationAuth(request, auth.csrfToken);
		noQuery(url);
		await requireEmptyRequestBody(request);
		const result = await getImageHistoryRuntime().service.deleteJob({
			jobId: params.job_id,
			requestId: locals.requestId,
			userId: auth.user.id
		});
		return json(
			{ deletion: { pending_files: result.pendingFiles, status: 'pending' } },
			{ headers: { 'Cache-Control': 'no-store' }, status: 202 }
		);
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};
