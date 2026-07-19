import { describe, expect, it, vi } from 'vitest';

import {
	FetchPublicEntryProbe,
	PublicEntryProbeError
} from '../../../../src/lib/server/integration/public-probe';

const NEW_API_ORIGIN = 'http://10.20.30.40:3000';
const SVELTE_ORIGIN = 'https://images.example.com';

function probeWith(response: Response): FetchPublicEntryProbe {
	const request = vi.fn<typeof fetch>().mockResolvedValue(response);
	return new FetchPublicEntryProbe(request);
}

describe('New API public entry probe', () => {
	it('accepts the exact unauthenticated response returned without a browser session', async () => {
		const probe = probeWith(
			new Response(JSON.stringify({ error: 'authentication required' }), {
				headers: {
					'Cache-Control': 'no-store, no-cache, must-revalidate, private, max-age=0',
					'Content-Type': 'application/json; charset=utf-8'
				},
				status: 401
			})
		);

		await expect(probe.probe(NEW_API_ORIGIN, SVELTE_ORIGIN)).resolves.toBeUndefined();
	});

		it('still accepts a login redirect from a browser-oriented deployment', async () => {
			const probe = probeWith(
				new Response(null, {
					headers: { Location: '/login?redirect=%2Fapi%2Fimage-sso%2Fauthorize' },
					status: 302
				})
			);

			await expect(probe.probe(NEW_API_ORIGIN, SVELTE_ORIGIN)).resolves.toBeUndefined();
		});

		it('accepts the default-theme sign-in redirect with the fixed callback only', async () => {
			const probe = probeWith(
				new Response(null, {
					headers: { Location: '/sign-in?redirect=%2Fapi%2Fimage-sso%2Fauthorize' },
					status: 302
				})
			);

			await expect(probe.probe(NEW_API_ORIGIN, SVELTE_ORIGIN)).resolves.toBeUndefined();
		});

	it('accepts the fixed Svelte authorization redirect', async () => {
		const probe = probeWith(
			new Response(null, {
				headers: { Location: `${SVELTE_ORIGIN}/auth/start?request=request_value` },
				status: 303
			})
		);

		await expect(probe.probe(NEW_API_ORIGIN, SVELTE_ORIGIN)).resolves.toBeUndefined();
	});

	it('rejects a generic 401 that does not identify the fixed New API route', async () => {
		const probe = probeWith(
			new Response(JSON.stringify({ error: 'unauthorized' }), {
				headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' },
				status: 401
			})
		);

		await expect(probe.probe(NEW_API_ORIGIN, SVELTE_ORIGIN)).rejects.toBeInstanceOf(
			PublicEntryProbeError
		);
	});

	it('rejects an oversized unauthenticated response before parsing it', async () => {
		const probe = probeWith(
			new Response(JSON.stringify({ error: 'authentication required', padding: 'x'.repeat(2048) }), {
				headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' },
				status: 401
			})
		);

		await expect(probe.probe(NEW_API_ORIGIN, SVELTE_ORIGIN)).rejects.toBeInstanceOf(
			PublicEntryProbeError
		);
	});

	it('requires exact JSON media type and no-store cache directive tokens', async () => {
		const probe = probeWith(
			new Response(JSON.stringify({ error: 'authentication required' }), {
				headers: { 'Cache-Control': 'x-no-store', 'Content-Type': 'application/jsonp' },
				status: 401
			})
		);

		await expect(probe.probe(NEW_API_ORIGIN, SVELTE_ORIGIN)).rejects.toBeInstanceOf(
			PublicEntryProbeError
		);
	});

		it('rejects redirects to an unrelated origin', async () => {
		const probe = probeWith(
			new Response(null, {
				headers: { Location: 'https://attacker.example/auth/start?request=request_value' },
				status: 302
			})
		);

		await expect(probe.probe(NEW_API_ORIGIN, SVELTE_ORIGIN)).rejects.toBeInstanceOf(
			PublicEntryProbeError
		);
		});

		it('rejects login redirects without the fixed callback', async () => {
			const probe = probeWith(
				new Response(null, { headers: { Location: '/sign-in?redirect=https%3A%2F%2Fattacker.example' }, status: 302 })
			);

			await expect(probe.probe(NEW_API_ORIGIN, SVELTE_ORIGIN)).rejects.toBeInstanceOf(
				PublicEntryProbeError
			);
		});
});
