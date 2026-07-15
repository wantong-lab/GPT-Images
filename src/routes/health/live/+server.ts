import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ locals }) => {
	return json(
		{
			request_id: locals.requestId,
			service: 'image-web',
			status: 'ok'
		},
		{
			headers: { 'Cache-Control': 'no-store' },
			status: 200
		}
	);
};
