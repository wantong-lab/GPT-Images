import type { RequestHandler } from './$types';

import { clearSessionCookie, SESSION_COOKIE } from '$lib/server/auth/cookies';
import { getAuthRuntime } from '$lib/server/auth/runtime';
import { getIntegrationRuntime } from '$lib/server/integration/runtime';
import { validateNewApiPublicOrigin } from '$lib/server/security/urls';
import { logger, serializeError } from '$lib/server/logger';

function redirectResponse(location: string): Response {
	return new Response(null, {
		headers: { 'Cache-Control': 'no-store', Location: location, 'Referrer-Policy': 'no-referrer' },
		status: 303
	});
}

export const GET: RequestHandler = async ({ cookies, locals, url }) => {
	try {
		const runtime = getAuthRuntime();
		await runtime.sessions.logout(cookies.get(SESSION_COOKIE));
		clearSessionCookie(cookies);
		if (url.search) throw new Error('logout query parameters are not allowed');
		const configured = await getIntegrationRuntime().repository.getCurrentConfiguration();
		if (!configured) throw new Error('public New API origin is unavailable');
		const publicOrigin = validateNewApiPublicOrigin(configured.publicUrl);
		return redirectResponse(`${publicOrigin}/api/image-sso/logout`);
	} catch (error) {
		clearSessionCookie(cookies);
		logger.warn(
			{ err: serializeError(error), request_id: locals.requestId },
			'Linked logout failed'
		);
		return redirectResponse('/auth/error');
	}
};
