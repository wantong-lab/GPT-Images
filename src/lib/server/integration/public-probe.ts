import { validateNewApiPublicOrigin } from '../security/urls';

export class PublicEntryProbeError extends Error {
	constructor() {
		super('New API public entry probe failed');
		this.name = 'PublicEntryProbeError';
	}
}

export interface PublicEntryProbe {
	probe(newApiPublicUrl: string, sveltePublicUrl: string): Promise<void>;
}

export class FetchPublicEntryProbe implements PublicEntryProbe {
	constructor(
		private readonly request: typeof fetch = fetch,
		private readonly timeoutMs = 10_000
	) {}

	async probe(newApiPublicUrl: string, sveltePublicUrl: string): Promise<void> {
		const newApiOrigin = validateNewApiPublicOrigin(newApiPublicUrl);
		const svelteOrigin = new URL(sveltePublicUrl).origin;
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
		try {
			const response = await this.request(`${newApiOrigin}/api/image-sso/authorize`, {
				cache: 'no-store',
				credentials: 'omit',
				headers: { Accept: 'text/html,application/json' },
				redirect: 'manual',
				signal: controller.signal
			});
			if (response.status !== 302 && response.status !== 303) throw new PublicEntryProbeError();
			const rawLocation = response.headers.get('Location');
			if (!rawLocation) throw new PublicEntryProbeError();
			const location = new URL(rawLocation, newApiOrigin);
			if (location.username || location.password || location.hash) throw new PublicEntryProbeError();
			const allowedLogin = location.origin === newApiOrigin && location.pathname === '/login';
			const allowedSvelte =
				location.origin === svelteOrigin &&
				location.pathname === '/auth/start' &&
				location.searchParams.has('request');
			if (!allowedLogin && !allowedSvelte) throw new PublicEntryProbeError();
		} catch (error) {
			if (error instanceof PublicEntryProbeError) throw error;
			throw new PublicEntryProbeError();
		} finally {
			clearTimeout(timeout);
		}
	}
}
