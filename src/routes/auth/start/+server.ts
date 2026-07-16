import type { RequestHandler } from './$types';

import { setSsoStateCookie } from '$lib/server/auth/cookies';
import { getAuthRuntime } from '$lib/server/auth/runtime';
import { logger, serializeError } from '$lib/server/logger';

function redirectResponse(location: string): Response {
	return new Response(null, {
		headers: { 'Cache-Control': 'no-store', Location: location, 'Referrer-Policy': 'no-referrer' },
		status: 303
	});
}

export const GET: RequestHandler = async ({ cookies, locals, url }) => {
	try {
		const entries = [...url.searchParams.entries()];
		if (entries.length !== 1 || entries[0]?.[0] !== 'request') throw new Error('invalid query');
		const result = await getAuthRuntime().sso.start(url.searchParams.get('request'));
		setSsoStateCookie(cookies, result.state);
		return redirectResponse(result.authorizeUrl);
	} catch (error) {
		logger.warn(
			{ err: serializeError(error), request_id: locals.requestId },
			'SSO start failed'
		);
		return redirectResponse('/auth/error');
	}
};
