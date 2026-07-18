import type { RequestHandler } from './$types';

import { errorResponse } from '$lib/server/errors';
import { getIntegrationRuntime } from '$lib/server/integration/runtime';
import { assertNoQuery, restrictedJson } from '$lib/server/integration/routes';

export const GET: RequestHandler = async ({ locals, url }) => {
	try {
		assertNoQuery(url);
		return restrictedJson({ status: await getIntegrationRuntime().service.bootstrapStatus() });
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};
