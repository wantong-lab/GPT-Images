import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

import { requireCsrf } from '$lib/server/auth/csrf';
import { requireAdmin } from '$lib/server/auth/roles';
import { getConfig } from '$lib/server/config';
import { getAdminRuntime } from '$lib/server/admin/runtime';
import { AppError, errorResponse } from '$lib/server/errors';
import { readLimitedJsonBody } from '$lib/server/http/request-body';

function assertNoQuery(url: URL): void {
	if ([...url.searchParams].length !== 0) throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
}

export const GET: RequestHandler = async ({ locals, url }) => {
	try {
		const auth = requireAdmin(locals.auth);
		assertNoQuery(url);
		return json(await getAdminRuntime().service.getSettings(auth.user.role), {
			headers: { 'Cache-Control': 'no-store' }
		});
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};

export const PATCH: RequestHandler = async ({ locals, request, url }) => {
	try {
		const auth = requireAdmin(locals.auth);
		const appOrigin = getConfig().appOrigin;
		if (!appOrigin) throw new AppError('AUTH_SERVICE_UNAVAILABLE', '身份服务暂时不可用。', 503);
		requireCsrf(request, appOrigin, auth.csrfToken);
		assertNoQuery(url);
		const body = await readLimitedJsonBody(request, 16_384);
		return json(
			await getAdminRuntime().service.updateSettings({
				actorId: auth.user.id,
				patch: body,
				requestId: locals.requestId,
				role: auth.user.role
			}),
			{ headers: { 'Cache-Control': 'no-store' } }
		);
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};
