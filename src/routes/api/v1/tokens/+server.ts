import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

import { requireAuthenticated } from '$lib/server/auth/roles';
import { AppError, errorResponse } from '$lib/server/errors';
import { getTokenRuntime } from '$lib/server/token/runtime';

export const GET: RequestHandler = async ({ locals, url }) => {
	try {
		const auth = requireAuthenticated(locals.auth);
		if ([...url.searchParams].length !== 0) {
			throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		}
		const tokens = await getTokenRuntime().service.listTokens(auth.user.newApiUserId);
		return json({ tokens }, { headers: { 'Cache-Control': 'no-store' } });
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};
