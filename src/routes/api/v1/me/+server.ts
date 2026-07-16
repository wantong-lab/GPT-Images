import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

import { errorResponse } from '$lib/server/errors';
import { requireAuthenticated } from '$lib/server/auth/roles';

export const GET: RequestHandler = ({ locals }) => {
	try {
		const auth = requireAuthenticated(locals.auth);
		return json(
			{
				csrf_token: auth.csrfToken,
				session_expires_at: auth.sessionExpiresAt.toISOString(),
				storage: {
					quota_bytes: auth.storage.quotaBytes,
					reserved_bytes: auth.storage.reservedBytes,
					temporary_bytes: auth.storage.temporaryBytes,
					unlimited: auth.storage.unlimited,
					used_bytes: auth.storage.resultBytes
				},
				user: {
					id: auth.user.id,
					new_api_user_id: auth.user.newApiUserId,
					role: auth.user.role,
					username: auth.user.username
				}
			},
			{ headers: { 'Cache-Control': 'no-store' } }
		);
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};
