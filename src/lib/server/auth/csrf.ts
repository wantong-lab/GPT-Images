import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { AppError } from '../errors';

const CSRF_CONTEXT = 'gpt-images:csrf:v1';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function safeTokenBuffer(value: string): Buffer | undefined {
	if (!TOKEN_PATTERN.test(value)) return undefined;
	const decoded = Buffer.from(value, 'base64url');
	if (decoded.byteLength !== 32 || decoded.toString('base64url') !== value) {
		decoded.fill(0);
		return undefined;
	}
	return decoded;
}

export function hashOpaqueToken(value: string): Buffer {
	return createHash('sha256').update(value, 'utf8').digest();
}

export function deriveCsrfToken(sessionToken: string): string {
	const token = safeTokenBuffer(sessionToken);
	if (!token) throw new AppError('INVALID_SESSION', '会话无效。', 401);
	try {
		return createHmac('sha256', token).update(CSRF_CONTEXT).digest('base64url');
	} finally {
		token.fill(0);
	}
}

export function isValidSessionToken(value: string): boolean {
	const token = safeTokenBuffer(value);
	if (!token) return false;
	token.fill(0);
	return true;
}

export function constantTimeTokenEqual(left: string, right: string): boolean {
	const leftBuffer = safeTokenBuffer(left);
	const rightBuffer = safeTokenBuffer(right);
	if (!leftBuffer || !rightBuffer) {
		leftBuffer?.fill(0);
		rightBuffer?.fill(0);
		return false;
	}
	try {
		return timingSafeEqual(leftBuffer, rightBuffer);
	} finally {
		leftBuffer.fill(0);
		rightBuffer.fill(0);
	}
}

export function requireRequestOrigin(request: Request, expectedOrigin: string): void {
	let origin: string;
	try {
		const rawOrigin = request.headers.get('Origin');
		if (!rawOrigin) throw new Error('missing origin');
		origin = new URL(rawOrigin).origin;
		if (rawOrigin !== origin) throw new Error('non-origin URL');
	} catch {
		throw new AppError('CSRF_REJECTED', '请求来源验证失败。', 403);
	}

	if (origin !== expectedOrigin) {
		throw new AppError('CSRF_REJECTED', '请求来源验证失败。', 403);
	}
}

export function requireCsrf(request: Request, expectedOrigin: string, expectedToken: string): void {
	requireRequestOrigin(request, expectedOrigin);
	const provided = request.headers.get('X-CSRF-Token') ?? '';
	if (!constantTimeTokenEqual(provided, expectedToken)) {
		throw new AppError('CSRF_REJECTED', '请求验证失败。', 403);
	}
}
