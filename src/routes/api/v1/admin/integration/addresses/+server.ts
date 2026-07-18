import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

import { requireCsrf } from '$lib/server/auth/csrf';
import { requireSuperAdmin } from '$lib/server/auth/roles';
import { getConfig } from '$lib/server/config';
import { getAdminRuntime } from '$lib/server/admin/runtime';
import { AppError, errorResponse } from '$lib/server/errors';
import { readLimitedJsonBody } from '$lib/server/http/request-body';

function assertNoQuery(url: URL): void {
	if ([...url.searchParams].length !== 0) throw new AppError('INVALID_REQUEST', '', 400);
}

const responseOptions = { headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } };

export const GET: RequestHandler = async ({ locals, url }) => {
	try {
		const auth = requireSuperAdmin(locals.auth);
		assertNoQuery(url);
		return json(await getAdminRuntime().service.getIntegrationAddresses(auth.user.role), responseOptions);
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};

export const PUT: RequestHandler = async ({ locals, request, url }) => {
	try {
		const auth = requireSuperAdmin(locals.auth);
		assertNoQuery(url);
		const appOrigin = getConfig().appOrigin;
		if (!appOrigin) throw new AppError('AUTH_SERVICE_UNAVAILABLE', '', 503);
		requireCsrf(request, appOrigin, auth.csrfToken);
		const patch = await readLimitedJsonBody(request, 16_384);
		return json(
			await getAdminRuntime().service.updateIntegrationAddresses({
				actorId: auth.user.id,
				patch,
				requestId: locals.requestId,
				role: auth.user.role
			}),
			responseOptions
		);
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};
