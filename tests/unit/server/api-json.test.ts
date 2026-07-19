import { describe, expect, it } from 'vitest';

import { readApiJson } from '../../../src/lib/api-json';

describe('API JSON response reader', () => {
	it('parses JSON responses with a charset', async () => {
		const response = new Response(JSON.stringify({ ok: true }), {
			headers: { 'Content-Type': 'application/json; charset=utf-8' }
		});

		await expect(readApiJson<{ ok: boolean }>(response, 'fallback')).resolves.toEqual({ ok: true });
	});

	it('turns an HTML 413 page into an upload error without exposing parser details', async () => {
		const response = new Response('<html><h1>413 Request Entity Too Large</h1></html>', {
			headers: { 'Content-Type': 'text/html' },
			status: 413
		});

		await expect(readApiJson(response, 'fallback')).rejects.toThrow(
			'上传图片超过网关限制，请压缩参考图后重试。'
		);
	});

	it.each([502, 503, 504])('turns an HTML %s response into a retryable service error', async (status) => {
		const response = new Response('<html><h1>upstream unavailable</h1></html>', {
			headers: { 'Content-Type': 'text/html' },
			status
		});

		await expect(readApiJson(response, 'fallback')).rejects.toThrow(
			'图片编辑服务暂时不可用，请稍后重试。'
		);
	});

	it('uses the caller fallback for malformed JSON instead of leaking a syntax error', async () => {
		const response = new Response('<html>not json</html>', {
			headers: { 'Content-Type': 'application/json' },
			status: 400
		});

		await expect(readApiJson(response, '任务提交失败。')).rejects.toThrow('任务提交失败。');
	});
});
