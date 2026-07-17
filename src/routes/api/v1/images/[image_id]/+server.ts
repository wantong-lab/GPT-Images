import type { RequestHandler } from './$types';

import { requireCsrf } from '$lib/server/auth/csrf';
import { requireAuthenticated } from '$lib/server/auth/roles';
import { getConfig } from '$lib/server/config';
import { AppError, errorResponse } from '$lib/server/errors';
import { requireEmptyRequestBody } from '$lib/server/http/request-body';
import { getImageHistoryRuntime } from '$lib/server/jobs/history-runtime';

export const DELETE: RequestHandler = async ({ locals, params, request, url }) => {
	try {
		const auth = requireAuthenticated(locals.auth);
		const appOrigin = getConfig().appOrigin;
		if (!appOrigin) throw new AppError('AUTH_SERVICE_UNAVAILABLE', '身份服务暂时不可用。', 503);
		requireCsrf(request, appOrigin, auth.csrfToken);
		if ([...url.searchParams].length !== 0) {
			throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		}
		await requireEmptyRequestBody(request);
		await getImageHistoryRuntime().service.deleteImage({
			imageId: params.image_id,
			requestId: locals.requestId,
			userId: auth.user.id
		});
		return new Response(null, { headers: { 'Cache-Control': 'no-store' }, status: 202 });
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};
