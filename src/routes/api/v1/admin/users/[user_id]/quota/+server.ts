import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

import { requireCsrf } from '$lib/server/auth/csrf';
import { requireAdmin } from '$lib/server/auth/roles';
import { getConfig } from '$lib/server/config';
import { getAdminRuntime } from '$lib/server/admin/runtime';
import { AppError, errorResponse } from '$lib/server/errors';
import { readLimitedJsonBody } from '$lib/server/http/request-body';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertUserId(value: string): void {
	if (!UUID_PATTERN.test(value)) throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
}

function assertNoQuery(url: URL): void {
	if ([...url.searchParams].length !== 0) throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
}

export const GET: RequestHandler = async ({ locals, params, url }) => {
	try {
		requireAdmin(locals.auth);
		assertNoQuery(url);
		assertUserId(params.user_id);
		return json(await getAdminRuntime().service.getUserQuota(params.user_id), { headers: { 'Cache-Control': 'no-store' } });
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};

export const PUT: RequestHandler = async ({ locals, params, request, url }) => {
	try {
		const auth = requireAdmin(locals.auth);
		const appOrigin = getConfig().appOrigin;
		if (!appOrigin) throw new AppError('AUTH_SERVICE_UNAVAILABLE', '身份服务暂时不可用。', 503);
		requireCsrf(request, appOrigin, auth.csrfToken);
		assertNoQuery(url);
		assertUserId(params.user_id);
		const body = await readLimitedJsonBody(request, 8_192);
		return json(
			await getAdminRuntime().service.updateUserQuota({
				actorId: auth.user.id,
				patch: body,
				requestId: locals.requestId,
				userId: params.user_id
			}),
			{ headers: { 'Cache-Control': 'no-store' } }
		);
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};
