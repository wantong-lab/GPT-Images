import type { RequestHandler } from './$types';

import { clearSessionCookie, SESSION_COOKIE } from '$lib/server/auth/cookies';
import { requireCsrf, requireRequestOrigin } from '$lib/server/auth/csrf';
import { getAuthRuntime } from '$lib/server/auth/runtime';
import { AppError, errorResponse } from '$lib/server/errors';

export const POST: RequestHandler = async ({ cookies, locals, request }) => {
	try {
		const runtime = getAuthRuntime();
		const origin = runtime.config.appOrigin;
		if (!origin) throw new AppError('AUTH_SERVICE_UNAVAILABLE', '身份服务暂时不可用。', 503);

		if (locals.auth.kind === 'unavailable') {
			throw new AppError('AUTH_SERVICE_UNAVAILABLE', '身份服务暂时不可用。', 503);
		}
		if (locals.auth.kind === 'authenticated') {
			requireCsrf(request, origin, locals.auth.csrfToken);
		} else {
			requireRequestOrigin(request, origin);
		}

		await runtime.sessions.logout(cookies.get(SESSION_COOKIE));
		clearSessionCookie(cookies);
		return new Response(null, { headers: { 'Cache-Control': 'no-store' }, status: 204 });
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};
