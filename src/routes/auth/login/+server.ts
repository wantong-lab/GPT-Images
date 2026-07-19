import type { RequestHandler } from './$types';

import { getIntegrationRuntime } from '$lib/server/integration/runtime';
import { logger, serializeError } from '$lib/server/logger';
import { validateNewApiPublicOrigin } from '$lib/server/security/urls';

function redirectResponse(location: string): Response {
	return new Response(null, {
		headers: { 'Cache-Control': 'no-store', Location: location, 'Referrer-Policy': 'no-referrer' },
		status: 303
	});
}

/**
 * Start login from the confirmed New API browser origin.
 *
 * The public origin is deliberately read from the paired integration view;
 * neither the internal Web URL nor the Worker URL is ever sent to the browser.
 */
export const GET: RequestHandler = async ({ locals, url }) => {
	try {
		if (url.search) throw new Error('login query parameters are not allowed');
		const configured = await getIntegrationRuntime().repository.getCurrentConfiguration();
		if (!configured) {
			throw new Error('public New API origin is unavailable');
		}

		const publicOrigin = validateNewApiPublicOrigin(configured.publicUrl);
		const target = new URL('/api/image-sso/authorize', publicOrigin);
		return redirectResponse(target.toString());
	} catch (error) {
		logger.warn(
			{ err: serializeError(error), request_id: locals.requestId },
			'New API login entry failed'
		);
		return redirectResponse('/auth/error');
	}
};
