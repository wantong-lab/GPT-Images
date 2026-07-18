import type { RequestHandler } from './$types';

import { requireRequestOrigin } from '$lib/server/auth/csrf';
import { errorResponse } from '$lib/server/errors';
import { requireEmptyRequestBody } from '$lib/server/http/request-body';
import { RECOVERY_SESSION_COOKIE } from '$lib/server/integration/cookies';
import { mapRecoveryError } from '$lib/server/integration/http';
import { getIntegrationRuntime } from '$lib/server/integration/runtime';
import {
	assertNoQuery,
	promotionProgressBody,
	requireApplicationOrigin,
	restrictedJson
} from '$lib/server/integration/routes';

export const POST: RequestHandler = async ({ cookies, locals, request, url }) => {
	try {
		assertNoQuery(url);
		requireRequestOrigin(request, requireApplicationOrigin());
		await requireEmptyRequestBody(request);
		const progress = await getIntegrationRuntime().service.startRecoveryPromotion({
			csrfToken: request.headers.get('X-CSRF-Token') ?? '',
			requestId: locals.requestId,
			sessionToken: cookies.get(RECOVERY_SESSION_COOKIE)
		});
		return restrictedJson(promotionProgressBody(progress), {
			status: progress.phase === 'acked' ? 200 : 202
		});
	} catch (error) {
		return errorResponse(mapRecoveryError(error), locals.requestId);
	}
};
