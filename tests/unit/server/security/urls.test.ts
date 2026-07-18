import { describe, expect, it, vi } from 'vitest';

import {
	assertDistinctNewApiOrigins,
	isAllowedInternalAddress,
	isAllowedPublicAddress,
	resolvePinnedInternalTarget,
	resolvePinnedPublicUrl,
	UrlSecurityError,
	validateApplicationOrigin,
	validateInternalBaseUrl,
	validateNewApiPublicOrigin,
	validatePublicOrigin
} from '$lib/server/security/urls';

describe('New API URL security', () => {
	it('canonicalizes root origins and requires HTTPS for public URLs', () => {
		expect(validatePublicOrigin('https://Example.COM:443')).toBe('https://example.com');
		expect(() => validatePublicOrigin('http://example.com')).toThrow(UrlSecurityError);
		expect(() => validatePublicOrigin('ftp://example.com')).toThrow(UrlSecurityError);
	});

	it('allows private literal HTTP only for a configured New API browser origin', () => {
		expect(validateNewApiPublicOrigin('http://10.20.30.40:3000')).toBe(
			'http://10.20.30.40:3000'
		);
		expect(validateNewApiPublicOrigin('http://127.0.0.1:3000')).toBe(
			'http://127.0.0.1:3000'
		);
		expect(() => validateNewApiPublicOrigin('http://example.com')).toThrow(UrlSecurityError);
		expect(() => validateNewApiPublicOrigin('http://8.8.8.8')).toThrow(UrlSecurityError);
	});

	it.each([
		'https://user:password@example.com',
		'https://example.com/path',
		'https://example.com/?query=1',
		'https://example.com/#fragment'
	])('rejects non-origin public URL %s', (value) => {
		expect(() => validatePublicOrigin(value)).toThrow(UrlSecurityError);
	});

	it('allows HTTP only outside production for the application origin', () => {
		expect(validateApplicationOrigin('http://localhost:5173', false)).toBe('http://localhost:5173');
		expect(() => validateApplicationOrigin('http://localhost:5173', true)).toThrow(
			UrlSecurityError
		);
	});

	it('allows Docker DNS syntax but rejects dangerous literal internal addresses', () => {
		expect(validateInternalBaseUrl('http://new-api:3000')).toBe('http://new-api:3000');
		expect(validateInternalBaseUrl('http://10.20.30.40:3000')).toBe('http://10.20.30.40:3000');
		expect(() => validateInternalBaseUrl('http://new-api:0')).toThrow(UrlSecurityError);

		for (const value of [
			'http://127.0.0.1:3000',
			'http://2130706433:3000',
			'http://0177.0.0.1:3000',
			'http://0x7f000001:3000',
			'http://169.254.169.254:3000',
			'http://0.0.0.0:3000',
			'http://8.8.8.8:3000',
			'http://[::1]:3000',
			'http://[::ffff:127.0.0.1]:3000',
			'http://[fe80::1]:3000'
		]) {
			expect(() => validateInternalBaseUrl(value), value).toThrow(UrlSecurityError);
		}
	});

	it.each([
		'file:///etc/passwd',
		'ftp://new-api:3000',
		'http://user:password@new-api:3000',
		'http://new-api:3000/path',
		'http://new-api:3000/?query=1',
		'http://new-api:3000/#fragment'
	])('rejects malformed internal base URL %s', (value) => {
		expect(() => validateInternalBaseUrl(value)).toThrow(UrlSecurityError);
	});

	it('only recognizes RFC1918 IPv4 and IPv6 ULA as internal', () => {
		expect(isAllowedInternalAddress('10.0.0.1')).toBe(true);
		expect(isAllowedInternalAddress('172.16.0.1')).toBe(true);
		expect(isAllowedInternalAddress('192.168.1.1')).toBe(true);
		expect(isAllowedInternalAddress('fd12:3456::1')).toBe(true);
		expect(isAllowedInternalAddress('100.64.0.1')).toBe(false);
		expect(isAllowedInternalAddress('::ffff:10.0.0.1')).toBe(false);
	});

	it('validates every DNS answer and pins a private address', async () => {
		const resolver = vi.fn().mockResolvedValue([
			{ address: '10.20.0.8', family: 4 },
			{ address: 'fd00::8', family: 6 }
		]);
		const target = await resolvePinnedInternalTarget('https://new-api:8443', resolver);

		expect(resolver).toHaveBeenCalledWith('new-api');
		expect(target).toMatchObject({
			address: '10.20.0.8',
			family: 4,
			port: 8443,
			protocol: 'https:',
			requestHost: 'new-api:8443',
			serverName: 'new-api'
		});
	});

	it('rejects public and mixed DNS answers before connecting', async () => {
		await expect(
			resolvePinnedInternalTarget('http://new-api:3000', async () => [
				{ address: '8.8.8.8', family: 4 }
			])
		).rejects.toThrow(UrlSecurityError);
		await expect(
			resolvePinnedInternalTarget('http://new-api:3000', async () => [
				{ address: '10.0.0.2', family: 4 },
				{ address: '203.0.113.8', family: 4 }
			])
		).rejects.toThrow(UrlSecurityError);
	});

	it('rejects identical public and internal origins after normalization', () => {
		expect(() => assertDistinctNewApiOrigins('https://new-api', 'https://new-api:443')).toThrow(
			UrlSecurityError
		);
	});

	it('pins signed HTTPS image URLs only when every DNS answer is public', async () => {
		const resolver = vi.fn().mockResolvedValue([
			{ address: '93.184.216.34', family: 4 },
			{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }
		]);
		await expect(
			resolvePinnedPublicUrl('https://cdn.example/image.png?sig=abc', resolver)
		).resolves.toMatchObject({
			path: '/image.png?sig=abc',
			target: {
				address: '93.184.216.34',
				origin: 'https://cdn.example',
				requestHost: 'cdn.example'
			}
		});
		expect(isAllowedPublicAddress('93.184.216.34')).toBe(true);
	});

	it.each([
		'http://cdn.example/image.png',
		'https://user:password@cdn.example/image.png',
		'https://cdn.example/image.png#fragment',
		'https://127.0.0.1/image.png',
		'https://169.254.169.254/latest/meta-data',
		'https://[::ffff:10.0.0.1]/image.png'
	])('rejects dangerous temporary image URL %s', async (value) => {
		await expect(resolvePinnedPublicUrl(value)).rejects.toThrow(UrlSecurityError);
	});

	it('rejects mixed public/private DNS answers for temporary images', async () => {
		await expect(
			resolvePinnedPublicUrl('https://cdn.example/image.png', async () => [
				{ address: '93.184.216.34', family: 4 },
				{ address: '10.0.0.8', family: 4 }
			])
		).rejects.toThrow(UrlSecurityError);
	});
});
