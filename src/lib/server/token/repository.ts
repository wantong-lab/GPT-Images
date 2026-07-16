import type { Pool } from 'pg';
import * as z from 'zod';
import { isSafeExternalText } from '../security/sensitive-text';

import {
	modelCapabilitiesSchema,
	modelIdSchema,
	type ModelCapability
} from './model-capabilities';

const modelCapabilityRowSchema = z.strictObject({
	capabilities: modelCapabilitiesSchema,
	display_name: z
		.string()
		.min(1)
		.max(255)
		.refine(isSafeExternalText),
	model_id: modelIdSchema,
	reservation_bytes_per_output: z.string().regex(/^(?:0|[1-9]\d*)$/)
});

interface ModelCapabilityDbRow {
	capabilities: unknown;
	display_name: string;
	model_id: string;
	reservation_bytes_per_output: string;
}

export class TokenRepositoryUnavailableError extends Error {
	constructor() {
		super('Token repository is unavailable');
		this.name = 'TokenRepositoryUnavailableError';
	}
}

function reservationBytes(value: string): number {
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 0) throw new TokenRepositoryUnavailableError();
	return parsed;
}

export class TokenRepository {
	constructor(private readonly pool: Pool) {}

	async getNewApiInternalUrl(): Promise<string | undefined> {
		try {
			const result = await this.pool.query<{ value: unknown }>(
				"SELECT value FROM app_settings WHERE key = 'new_api_internal_url'"
			);
			const value = result.rows[0]?.value;
			return typeof value === 'string' ? value : undefined;
		} catch {
			throw new TokenRepositoryUnavailableError();
		}
	}

	async listEnabledModelCapabilities(modelIds: readonly string[]): Promise<ModelCapability[]> {
		if (modelIds.length === 0) return [];
		if (
			modelIds.length > 10_000 ||
			new Set(modelIds).size !== modelIds.length ||
			modelIds.some((modelId) => !modelIdSchema.safeParse(modelId).success)
		) {
			throw new TokenRepositoryUnavailableError();
		}

		try {
			const result = await this.pool.query<ModelCapabilityDbRow>(
				`SELECT model_id, display_name, capabilities,
			        reservation_bytes_per_output::text AS reservation_bytes_per_output
				 FROM model_capabilities
				 WHERE enabled IS TRUE AND model_id = ANY($1::text[])
				 ORDER BY model_id`,
				[modelIds]
			);
			const requested = new Set(modelIds);
			const seen = new Set<string>();
			return result.rows.map((row) => {
				const parsed = modelCapabilityRowSchema.safeParse(row);
				if (!parsed.success || !requested.has(parsed.data.model_id) || seen.has(parsed.data.model_id)) {
					throw new TokenRepositoryUnavailableError();
				}
				seen.add(parsed.data.model_id);
				return {
					capabilities: parsed.data.capabilities,
					displayName: parsed.data.display_name,
					modelId: parsed.data.model_id,
					reservationBytesPerOutput: reservationBytes(
						parsed.data.reservation_bytes_per_output
					)
				};
			});
		} catch (error) {
			if (error instanceof TokenRepositoryUnavailableError) throw error;
			throw new TokenRepositoryUnavailableError();
		}
	}
}
