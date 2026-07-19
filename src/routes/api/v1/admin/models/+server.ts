import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

import { requireCsrf } from '$lib/server/auth/csrf';
import { requireAdmin } from '$lib/server/auth/roles';
import { getAdminRuntime } from '$lib/server/admin/runtime';
import { getConfig } from '$lib/server/config';
import { AppError, errorResponse } from '$lib/server/errors';
import { readLimitedJsonBody } from '$lib/server/http/request-body';

function assertNoQuery(url: URL): void {
	if ([...url.searchParams].length !== 0) throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
}

export const GET: RequestHandler = async ({ locals, url }) => {
	try {
		requireAdmin(locals.auth);
		assertNoQuery(url);
		return json(await getAdminRuntime().service.listModels(), {
			headers: { 'Cache-Control': 'no-store' }
		});
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};

export const POST: RequestHandler = async ({ locals, request, url }) => {
	try {
		const auth = requireAdmin(locals.auth);
		const appOrigin = getConfig().appOrigin;
		if (!appOrigin) throw new AppError('AUTH_SERVICE_UNAVAILABLE', '身份服务暂时不可用。', 503);
		requireCsrf(request, appOrigin, auth.csrfToken);
		assertNoQuery(url);
		const result = await getAdminRuntime().service.createModel({
			actorId: auth.user.id,
			model: await readLimitedJsonBody(request, 131_072),
			requestId: locals.requestId,
			role: auth.user.role
		});
		return json(result, { headers: { 'Cache-Control': 'no-store' }, status: 201 });
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};
