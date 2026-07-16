import type { RequestHandler } from './$types';

export const GET: RequestHandler = () =>
	new Response('登录失败，请返回 New API 后重试。', {
		headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' },
		status: 401
	});
