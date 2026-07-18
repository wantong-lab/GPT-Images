import type { Cookies } from '@sveltejs/kit';

export const RECOVERY_SESSION_COOKIE = 'gpt_images_recovery_session';
export const SETUP_SESSION_COOKIE = 'gpt_images_setup_session';

function options(appOrigin: string, expiresAt?: Date) {
	return {
		expires: expiresAt,
		httpOnly: true,
		path: '/',
		sameSite: 'strict' as const,
		secure: new URL(appOrigin).protocol === 'https:'
	};
}

export function setSetupSessionCookie(
	cookies: Cookies,
	appOrigin: string,
	token: string,
	expiresAt: Date
): void {
	cookies.set(SETUP_SESSION_COOKIE, token, options(appOrigin, expiresAt));
}

export function clearSetupSessionCookie(cookies: Cookies, appOrigin: string): void {
	cookies.delete(SETUP_SESSION_COOKIE, options(appOrigin));
}

export function setRecoverySessionCookie(
	cookies: Cookies,
	appOrigin: string,
	token: string,
	expiresAt: Date
): void {
	cookies.set(RECOVERY_SESSION_COOKIE, token, options(appOrigin, expiresAt));
}

export function clearRecoverySessionCookie(cookies: Cookies, appOrigin: string): void {
	cookies.delete(RECOVERY_SESSION_COOKIE, options(appOrigin));
}
