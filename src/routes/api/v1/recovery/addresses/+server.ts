import type { RequestHandler } from './$types';

import { requireRequestOrigin } from '$lib/server/auth/csrf';
import { AppError, errorResponse } from '$lib/server/errors';
import { readLimitedJsonBody } from '$lib/server/http/request-body';
import { RECOVERY_SESSION_COOKIE } from '$lib/server/integration/cookies';
import { mapRecoveryError } from '$lib/server/integration/http';
import { getIntegrationRuntime } from '$lib/server/integration/runtime';
import {
	assertNoQuery,
	requireApplicationOrigin,
	restrictedJson
} from '$lib/server/integration/routes';
import { integrationAddressesSchema } from '$lib/server/integration/schemas';

export const PUT: RequestHandler = async ({ cookies, locals, request, url }) => {
	try {
		assertNoQuery(url);
		requireRequestOrigin(request, requireApplicationOrigin());
		const parsed = integrationAddressesSchema.safeParse(await readLimitedJsonBody(request, 16_384));
		if (!parsed.success) throw new AppError('INVALID_REQUEST', '', 400);
		const saved = await getIntegrationRuntime().service.saveRecoveryAddresses({
			addressDraft: {
				publicUrl: parsed.data.new_api_public_url,
				webUrl: parsed.data.new_api_web_url,
				workerUrl: parsed.data.new_api_worker_url
			},
			csrfToken: request.headers.get('X-CSRF-Token') ?? '',
			expectedVersion: parsed.data.expected_candidate_version,
			requestId: locals.requestId,
			sessionToken: cookies.get(RECOVERY_SESSION_COOKIE)
		});
		return restrictedJson({ candidate_version: saved.version });
	} catch (error) {
		return errorResponse(mapRecoveryError(error), locals.requestId);
	}
};
