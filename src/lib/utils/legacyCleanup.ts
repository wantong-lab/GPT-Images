import { browser } from '$app/environment';

let cleanupComplete = false;

export function cleanupLegacyStorage(): void {
	if (!browser || cleanupComplete) return;
	cleanupComplete = true;

	try {
		localStorage.removeItem('openai-api-key');
	} catch {
		// Storage can be unavailable in hardened or private browsing contexts.
	}
}
