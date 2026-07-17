import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import * as z from 'zod';

import { requireCsrf } from '$lib/server/auth/csrf';
import { requireAdmin } from '$lib/server/auth/roles';
import { getConfig } from '$lib/server/config';
import { AppError, errorResponse } from '$lib/server/errors';
import { readLimitedJsonBody } from '$lib/server/http/request-body';
import { getImageHistoryRuntime } from '$lib/server/jobs/history-runtime';
import { isSafeExternalText } from '$lib/server/security/sensitive-text';

const requestSchema = z
	.object({
		confirm: z.literal(true),
		reason: z.string().trim().min(1).max(2_000).refine(isSafeExternalText)
	})
	.strict();

export const POST: RequestHandler = async ({ locals, params, request, url }) => {
	try {
		const auth = requireAdmin(locals.auth);
		const appOrigin = getConfig().appOrigin;
		if (!appOrigin) throw new AppError('AUTH_SERVICE_UNAVAILABLE', '身份服务暂时不可用。', 503);
		requireCsrf(request, appOrigin, auth.csrfToken);
		if ([...url.searchParams].length !== 0) {
			throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		}
		const body = await readLimitedJsonBody(request, 4_096);
		const parsed = requestSchema.safeParse(body);
		if (!parsed.success) throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		const permit = await getImageHistoryRuntime().service.createAdminImagePermit({
			adminId: auth.user.id,
			imageId: params.image_id,
			reason: parsed.data.reason,
			requestId: locals.requestId
		});
		return json(
			{ expires_at: permit.expiresAt.toISOString(), permit: permit.permit },
			{ headers: { 'Cache-Control': 'no-store' }, status: 201 }
		);
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};
