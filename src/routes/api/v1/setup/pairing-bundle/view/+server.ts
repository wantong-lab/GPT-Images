import type { RequestHandler } from './$types';

import { requireRequestOrigin } from '$lib/server/auth/csrf';
import { AppError, errorResponse } from '$lib/server/errors';
import { SETUP_SESSION_COOKIE } from '$lib/server/integration/cookies';
import { mapSetupError } from '$lib/server/integration/http';
import { getIntegrationRuntime } from '$lib/server/integration/runtime';
import {
	assertNoQuery,
	requireApplicationOrigin,
	restrictedJson
} from '$lib/server/integration/routes';

export const POST: RequestHandler = async ({ cookies, locals, request, url }) => {
	try {
		assertNoQuery(url);
		requireRequestOrigin(request, requireApplicationOrigin());
		if (request.body !== null) throw new AppError('INVALID_REQUEST', '', 400);
		const bundle = await getIntegrationRuntime().service.viewPairingBundle({
			csrfToken: request.headers.get('X-CSRF-Token') ?? '',
			requestId: locals.requestId,
			sessionToken: cookies.get(SETUP_SESSION_COOKIE)
		});
		return restrictedJson({
			web_service_key: bundle.webServiceKey,
			worker_service_key: bundle.workerServiceKey
		});
	} catch (error) {
		return errorResponse(mapSetupError(error), locals.requestId);
	}
};
