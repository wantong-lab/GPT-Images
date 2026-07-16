import type { Cookies } from '@sveltejs/kit';

export const SESSION_COOKIE = '__Host-gpt_images_session';
export const SSO_STATE_COOKIE = '__Host-gpt_images_sso_state';

const BASE_COOKIE_OPTIONS = {
	httpOnly: true,
	path: '/',
	sameSite: 'lax' as const,
	secure: true
};

export function setSessionCookie(cookies: Cookies, token: string, expiresAt: Date): void {
	cookies.set(SESSION_COOKIE, token, { ...BASE_COOKIE_OPTIONS, expires: expiresAt });
}

export function clearSessionCookie(cookies: Cookies): void {
	cookies.delete(SESSION_COOKIE, BASE_COOKIE_OPTIONS);
}

export function setSsoStateCookie(cookies: Cookies, state: string): void {
	cookies.set(SSO_STATE_COOKIE, state, { ...BASE_COOKIE_OPTIONS, maxAge: 120 });
}

export function clearSsoStateCookie(cookies: Cookies): void {
	cookies.delete(SSO_STATE_COOKIE, BASE_COOKIE_OPTIONS);
}
