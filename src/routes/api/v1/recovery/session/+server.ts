import type { RequestHandler } from './$types';

import { getConfig } from '$lib/server/config';
import { AppError, errorResponse } from '$lib/server/errors';
import { readLimitedJsonBody } from '$lib/server/http/request-body';
import { setRecoverySessionCookie } from '$lib/server/integration/cookies';
import { mapRecoveryError } from '$lib/server/integration/http';
import { getIntegrationRuntime } from '$lib/server/integration/runtime';
import { assertNoQuery, restrictedJson } from '$lib/server/integration/routes';
import { restrictedCredentialSchema } from '$lib/server/integration/schemas';

export const POST: RequestHandler = async ({ cookies, locals, request, url }) => {
	try {
		assertNoQuery(url);
		const parsed = restrictedCredentialSchema.safeParse(await readLimitedJsonBody(request, 2_048));
		if (!parsed.success) throw new AppError('INVALID_REQUEST', '', 400);
		const session = await getIntegrationRuntime().service.createRecoverySession(
			parsed.data.token,
			locals.requestId
		);
		const appOrigin = getConfig().appOrigin;
		if (!appOrigin) throw new Error('Application origin is unavailable');
		setRecoverySessionCookie(cookies, appOrigin, session.sessionToken, session.expiresAt);
		return restrictedJson(
			{ csrf_token: session.csrfToken, expires_at: session.expiresAt.toISOString() },
			{ status: 201 }
		);
	} catch (error) {
		return errorResponse(mapRecoveryError(error), locals.requestId);
	}
};
