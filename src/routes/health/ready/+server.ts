import type { RequestHandler } from './$types';
import { AppError, errorResponse } from '$lib/server/errors';

export const GET: RequestHandler = ({ locals }) => {
	return errorResponse(
		new AppError(
			'DEPENDENCIES_NOT_READY',
			'服务依赖尚未接入。',
			503,
			{
				checks: {
					postgres: 'not_implemented',
					redis: 'not_implemented',
					storage: 'not_implemented'
				}
			}
		),
		locals.requestId
	);
};
