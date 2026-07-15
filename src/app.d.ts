declare global {
	namespace App {
		interface Error {
			code: string;
			details: Record<string, unknown>;
			message: string;
			request_id: string;
		}

		interface Locals {
			requestId: string;
		}
	}
}

export {};
