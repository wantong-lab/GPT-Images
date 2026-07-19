import type { RequestHandler } from './$types';

import { clearSessionCookie, SESSION_COOKIE } from '$lib/server/auth/cookies';
import { getAuthRuntime } from '$lib/server/auth/runtime';
import { logger, serializeError } from '$lib/server/logger';

function redirectResponse(location: string): Response {
	return new Response(null, {
		headers: { 'Cache-Control': 'no-store', Location: location, 'Referrer-Policy': 'no-referrer' },
		status: 303
	});
}

/**
 * Final leg of the linked logout flow. New API has already cleared its browser
 * session before redirecting here; this endpoint is intentionally not allowed
 * to start another redirect back to New API.
 */
export const GET: RequestHandler = async ({ cookies, locals, url }) => {
	try {
		if (url.search) throw new Error('logout completion query parameters are not allowed');
		await getAuthRuntime().sessions.logout(cookies.get(SESSION_COOKIE));
		clearSessionCookie(cookies);
		return redirectResponse('/');
	} catch (error) {
		clearSessionCookie(cookies);
		logger.warn(
			{ err: serializeError(error), request_id: locals.requestId },
			'Linked logout completion failed'
		);
		return redirectResponse('/auth/error');
	}
};
