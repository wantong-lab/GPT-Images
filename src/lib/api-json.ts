export async function readApiJson<T>(response: Response, fallback: string): Promise<T> {
	const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
	if (!contentType?.includes('json')) {
		if (response.status === 413) {
			throw new Error('上传图片超过网关限制，请压缩参考图后重试。');
		}
		if (response.status === 502 || response.status === 503 || response.status === 504) {
			throw new Error('图片编辑服务暂时不可用，请稍后重试。');
		}
		throw new Error(response.ok ? fallback : `请求失败（HTTP ${response.status}）。`);
	}
	try {
		return (await response.json()) as T;
	} catch {
		throw new Error(fallback);
	}
}
