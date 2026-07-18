import * as z from 'zod';

export const restrictedCredentialSchema = z.strictObject({
	token: z.string().min(1).max(256)
});

export const integrationAddressesSchema = z.strictObject({
	expected_candidate_version: z.number().int().nonnegative().safe(),
	new_api_public_url: z.string().trim().min(1).max(2048),
	new_api_web_url: z.string().trim().min(1).max(2048),
	new_api_worker_url: z.string().trim().min(1).max(2048)
});
