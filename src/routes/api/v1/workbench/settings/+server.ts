import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

import { getAdminRuntime } from '$lib/server/admin/runtime';
import { requireAuthenticated } from '$lib/server/auth/roles';
import { AppError, errorResponse } from '$lib/server/errors';

export const GET: RequestHandler = async ({ locals, url }) => {
	try {
		requireAuthenticated(locals.auth);
		if ([...url.searchParams].length !== 0) {
			throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		}
		return json(await getAdminRuntime().service.getWorkbenchSettings(), {
			headers: { 'Cache-Control': 'no-store' }
		});
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};
