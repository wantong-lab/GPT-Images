import type { RequestHandler } from './$types';

import { requireAuthenticated } from '$lib/server/auth/roles';
import { AppError, errorResponse } from '$lib/server/errors';
import { getImageHistoryRuntime } from '$lib/server/jobs/history-runtime';
import { imageContentResponse } from '$lib/server/jobs/history-service';

export const GET: RequestHandler = async ({ locals, params, request, url }) => {
	try {
		const auth = requireAuthenticated(locals.auth);
		for (const key of url.searchParams.keys()) {
			if (key !== 'download' || url.searchParams.getAll(key).length !== 1) {
				throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
			}
		}
		const download = url.searchParams.get('download');
		if (download !== null && download !== '1') {
			throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		}
		const content = await getImageHistoryRuntime().service.openOwnedImage(
			params.image_id,
			auth.user.id
		);
		return imageContentResponse(content, request, { attachment: download === '1' });
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};
