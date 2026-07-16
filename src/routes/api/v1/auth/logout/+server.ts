import type { RequestHandler } from './$types';

import { clearSessionCookie, SESSION_COOKIE } from '$lib/server/auth/cookies';
import { requireCsrf, requireRequestOrigin } from '$lib/server/auth/csrf';
import { getAuthRuntime } from '$lib/server/auth/runtime';
import { getConfig } from '$lib/server/config';
import { AppError, errorResponse } from '$lib/server/errors';
import { logger } from '$lib/server/logger';

export const POST: RequestHandler = async ({ cookies, locals, request }) => {
	try {
		const origin = getConfig().appOrigin;
		if (!origin) throw new AppError('AUTH_SERVICE_UNAVAILABLE', '身份服务暂时不可用。', 503);

		if (locals.auth.kind === 'authenticated') {
			requireCsrf(request, origin, locals.auth.csrfToken);
		} else {
			requireRequestOrigin(request, origin);
		}

	} catch (error) {
		return errorResponse(error, locals.requestId);
	}

	try {
		await getAuthRuntime().sessions.logout(cookies.get(SESSION_COOKIE));
	} catch {
		logger.warn({ request_id: locals.requestId }, 'Session revocation failed during logout');
	}
	clearSessionCookie(cookies);
	return new Response(null, { headers: { 'Cache-Control': 'no-store' }, status: 204 });
};
