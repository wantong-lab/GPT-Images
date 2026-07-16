import { describe, expect, it } from 'vitest';

import {
	constantTimeTokenEqual,
	deriveCsrfToken,
	hashOpaqueToken,
	requireCsrf,
	requireRequestOrigin
} from '$lib/server/auth/csrf';
import { AppError } from '$lib/server/errors';

const sessionToken = Buffer.alloc(32, 1).toString('base64url');
const appOrigin = 'https://images.example.test';

describe('CSRF protection', () => {
	it('derives a stable high-entropy token and only exposes its hash for persistence', () => {
		const first = deriveCsrfToken(sessionToken);
		const second = deriveCsrfToken(sessionToken);
		expect(first).toBe(second);
		expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(hashOpaqueToken(first)).toHaveLength(32);
		expect(hashOpaqueToken(first).toString('hex')).not.toContain(first);
	});

	it('uses length-safe constant-time token comparison', () => {
		const token = deriveCsrfToken(sessionToken);
		expect(constantTimeTokenEqual(token, token)).toBe(true);
		expect(constantTimeTokenEqual(token, Buffer.alloc(32, 2).toString('base64url'))).toBe(false);
		expect(constantTimeTokenEqual(token, `${token.slice(0, -1)}_`)).toBe(false);
		expect(constantTimeTokenEqual(token, 'short')).toBe(false);
	});

	it('requires an exact Origin and matching X-CSRF-Token', () => {
		const token = deriveCsrfToken(sessionToken);
		const valid = new Request(`${appOrigin}/api/v1/jobs`, {
			headers: { Origin: appOrigin, 'X-CSRF-Token': token },
			method: 'POST'
		});
		expect(() => requireCsrf(valid, appOrigin, token)).not.toThrow();

		for (const request of [
			new Request(`${appOrigin}/api/v1/jobs`, { method: 'POST' }),
			new Request(`${appOrigin}/api/v1/jobs`, {
				headers: { Origin: 'https://attacker.example', 'X-CSRF-Token': token },
				method: 'POST'
			}),
			new Request(`${appOrigin}/api/v1/jobs`, {
				headers: { Origin: appOrigin, 'X-CSRF-Token': 'b'.repeat(43) },
				method: 'POST'
			})
		]) {
			expect(() => requireCsrf(request, appOrigin, token)).toThrow(AppError);
		}
	});

	it('rejects Origin values that include a path or serialize to null', () => {
		for (const origin of [`${appOrigin}/path`, 'null']) {
			const request = new Request(`${appOrigin}/api/v1/auth/logout`, {
				headers: { Origin: origin },
				method: 'POST'
			});
			expect(() => requireRequestOrigin(request, appOrigin)).toThrow(AppError);
		}
	});
});
