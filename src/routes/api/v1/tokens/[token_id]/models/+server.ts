import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

import { requireAuthenticated } from '$lib/server/auth/roles';
import { AppError, errorResponse } from '$lib/server/errors';
import { getTokenRuntime } from '$lib/server/token/runtime';

function parseTokenId(value: string): number {
	if (!/^[1-9]\d{0,15}$/.test(value)) {
		throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
	}
	const tokenId = Number(value);
	if (!Number.isSafeInteger(tokenId)) {
		throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
	}
	return tokenId;
}

export const GET: RequestHandler = async ({ locals, params, url }) => {
	try {
		const auth = requireAuthenticated(locals.auth);
		if ([...url.searchParams].length !== 0) {
			throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		}
		const tokenId = parseTokenId(params.token_id);
		const models = await getTokenRuntime().service.listModels(auth.user.newApiUserId, tokenId);
		return json({ models }, { headers: { 'Cache-Control': 'no-store' } });
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};
