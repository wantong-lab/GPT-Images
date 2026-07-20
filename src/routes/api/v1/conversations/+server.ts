import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

import { requireAuthenticated } from '$lib/server/auth/roles';
import { AppError, errorResponse } from '$lib/server/errors';
import { getImageHistoryRuntime } from '$lib/server/jobs/history-runtime';

function conversationQuery(url: URL): { cursor?: string; limit?: number } {
	const allowed = new Set(['cursor', 'limit']);
	for (const key of url.searchParams.keys()) {
		if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) {
			throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		}
	}
	const cursor = url.searchParams.get('cursor') ?? undefined;
	const limitValue = url.searchParams.get('limit');
	let limit: number | undefined;
	if (limitValue !== null) {
		if (!/^(?:[1-9]|[1-9]\d|100)$/.test(limitValue)) {
			throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		}
		limit = Number(limitValue);
	}
	return {
		...(cursor === undefined ? {} : { cursor }),
		...(limit === undefined ? {} : { limit })
	};
}

export const GET: RequestHandler = async ({ locals, url }) => {
	try {
		const auth = requireAuthenticated(locals.auth);
		const page = await getImageHistoryRuntime().service.listConversations({
			...conversationQuery(url),
			userId: auth.user.id
		});
		return json(
			{ conversations: page.conversations, next_cursor: page.nextCursor },
			{ headers: { 'Cache-Control': 'no-store' } }
		);
	} catch (error) {
		return errorResponse(error, locals.requestId);
	}
};
