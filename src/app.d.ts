import type { RequestAuth } from '$lib/server/auth/types';

declare global {
	namespace App {
		interface Error {
			code: string;
			details: Record<string, unknown>;
			message: string;
			request_id: string;
		}

		interface Locals {
			auth: RequestAuth;
			requestId: string;
		}
	}
}

export {};
