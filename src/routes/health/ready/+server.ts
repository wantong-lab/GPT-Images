import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { checkDependencies, dependenciesReady } from '$lib/server/dependencies';
import { AppError, errorResponse } from '$lib/server/errors';

export const GET: RequestHandler = async ({ locals }) => {
	const checks = await checkDependencies();
	if (dependenciesReady(checks)) {
		return json(
			{ checks, request_id: locals.requestId, service: 'image-web', status: 'ok' },
			{ headers: { 'Cache-Control': 'no-store' } }
		);
	}

	return errorResponse(
		new AppError(
			'DEPENDENCIES_NOT_READY',
			'服务依赖未就绪。',
			503,
			{ checks }
		),
		locals.requestId
	);
};
