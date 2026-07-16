import { AppError } from '../errors';
import {
	NewApiTokenNotFoundError,
	NewApiTokenOwnerRejectedError,
	NewApiTokenRejectedError,
	NewApiTokenUnavailableError,
	type NewApiTokenClient,
	type NewApiTokenMetadata
} from '../new-api/token-client';
import type { ModelCapability } from './model-capabilities';
import { TokenRepositoryUnavailableError, type TokenRepository } from './repository';

export interface TokenClientProvider {
	create(): Promise<NewApiTokenClient>;
}

export interface TokenListItem {
	expires_at: number | null;
	id: number;
	masked_key: string;
	name: string;
	remaining_quota: number;
	status: NewApiTokenMetadata['status'];
	unlimited_quota: boolean;
}

export interface TokenModelItem {
	capabilities: ModelCapability['capabilities'];
	display_name: string;
	id: string;
	reservation_bytes_per_output: number;
}

function userDisabled(): AppError {
	return new AppError('USER_DISABLED', '当前账户已停用。', 403);
}

function tokenNotFound(): AppError {
	return new AppError('TOKEN_NOT_FOUND', '所选密钥不存在或不可用。', 404);
}

function tokenServiceUnavailable(): AppError {
	return new AppError('TOKEN_SERVICE_UNAVAILABLE', '密钥服务暂时不可用。', 503);
}

function serializeToken(token: NewApiTokenMetadata): TokenListItem {
	return {
		expires_at: token.expiresAt,
		id: token.id,
		masked_key: token.maskedKey,
		name: token.name,
		remaining_quota: token.remainingQuota,
		status: token.status,
		unlimited_quota: token.unlimitedQuota
	};
}

function serializeModel(model: ModelCapability): TokenModelItem {
	return {
		capabilities: model.capabilities,
		display_name: model.displayName,
		id: model.modelId,
		reservation_bytes_per_output: model.reservationBytesPerOutput
	};
}

export class TokenService {
	constructor(
		private readonly clients: TokenClientProvider,
		private readonly repository: TokenRepository
	) {}

	async listTokens(userId: number): Promise<TokenListItem[]> {
		try {
			const client = await this.clients.create();
			return (await client.listTokens(userId)).map(serializeToken);
		} catch (error) {
			if (error instanceof NewApiTokenOwnerRejectedError) throw userDisabled();
			if (
				error instanceof NewApiTokenUnavailableError ||
				error instanceof TokenRepositoryUnavailableError
			) {
				throw tokenServiceUnavailable();
			}
			throw error;
		}
	}

	async listModels(userId: number, tokenId: number): Promise<TokenModelItem[]> {
		try {
			const client = await this.clients.create();
			const allowedModelIds = await client.listModels(userId, tokenId);
			const enabledModels = await this.repository.listEnabledModelCapabilities(allowedModelIds);
			const byId = new Map(enabledModels.map((model) => [model.modelId, model]));
			return allowedModelIds.flatMap((modelId) => {
				const model = byId.get(modelId);
				return model ? [serializeModel(model)] : [];
			});
		} catch (error) {
			if (error instanceof NewApiTokenOwnerRejectedError) throw userDisabled();
			if (error instanceof NewApiTokenNotFoundError || error instanceof NewApiTokenRejectedError) {
				throw tokenNotFound();
			}
			if (
				error instanceof NewApiTokenUnavailableError ||
				error instanceof TokenRepositoryUnavailableError
			) {
				throw tokenServiceUnavailable();
			}
			throw error;
		}
	}
}
