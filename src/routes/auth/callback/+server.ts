import type { RequestHandler } from './$types';

import {
	clearSsoStateCookie,
	setSessionCookie,
	SSO_STATE_COOKIE
} from '$lib/server/auth/cookies';
import { getAuthRuntime } from '$lib/server/auth/runtime';
import { logger, serializeError } from '$lib/server/logger';

function redirectResponse(location: string): Response {
	return new Response(null, {
		headers: { 'Cache-Control': 'no-store', Location: location, 'Referrer-Policy': 'no-referrer' },
		status: 303
	});
}

export const GET: RequestHandler = async ({ cookies, locals, url }) => {
	const stateCookie = cookies.get(SSO_STATE_COOKIE);
	clearSsoStateCookie(cookies);

	try {
		const entries = [...url.searchParams.entries()];
		if (
			entries.length !== 2 ||
			url.searchParams.getAll('ticket').length !== 1 ||
			url.searchParams.getAll('state').length !== 1
		) {
			throw new Error('invalid query');
		}
		const session = await getAuthRuntime().sso.callback(
			url.searchParams.get('ticket'),
			url.searchParams.get('state'),
			stateCookie
		);
		setSessionCookie(cookies, session.token, session.auth.sessionExpiresAt);
		return redirectResponse('/');
	} catch (error) {
		logger.warn(
			{ err: serializeError(error), request_id: locals.requestId },
			'SSO callback failed'
		);
		return redirectResponse('/auth/error');
	}
};
