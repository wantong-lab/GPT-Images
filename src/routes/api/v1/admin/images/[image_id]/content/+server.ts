import type { RequestHandler } from './$types';

import { requireAdmin } from '$lib/server/auth/roles';
import { AppError, errorResponse } from '$lib/server/errors';
import { getImageHistoryRuntime } from '$lib/server/jobs/history-runtime';
import { imageContentResponse } from '$lib/server/jobs/history-service';

export const GET: RequestHandler = async ({ locals, params, request, url }) => {
	try {
		const auth = requireAdmin(locals.auth);
		if (
			[...url.searchParams.keys()].some((key) => key !== 'permit') ||
			url.searchParams.getAll('permit').length !== 1
		) {
			throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		}
		const permit = url.searchParams.get('permit');
		if (!permit) throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		const content = await getImageHistoryRuntime().service.openAdminImage({
			adminId: auth.user.id,
			imageId: params.image_id,
			permit
		});
		return imageContentResponse(content, request);
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};

export const HEAD: RequestHandler = () =>
	new Response(null, {
		headers: { Allow: 'GET', 'Cache-Control': 'no-store' },
		status: 405
	});
