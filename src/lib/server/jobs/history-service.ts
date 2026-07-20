import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';

import type Redis from 'ioredis';

import { AppError } from '../errors';
import { StorageError, type FileStorage } from '../storage';
import {
	HistoryRepositoryError,
	type AuthorizedImage,
	type CancelJobResult,
	type HistoryAttempt,
	type HistoryCursor,
	type HistoryConversationDetail,
	type HistoryConversationJob,
	type HistoryConversationSummary,
	type HistoryImage,
	type HistoryJobDetail,
	type HistoryJobSummary,
	type HistoryRepository,
	type ImageJobStatus
} from './history-repository';

const CURSOR_MAX_LENGTH = 512;
const ADMIN_PERMIT_TTL_SECONDS = 60;
const PERMIT_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const ADMIN_PERMIT_PREFIX = 'admin-image-access:';
const HISTORY_TITLE_FALLBACK = '历史创作';
const HISTORY_TITLE_MAX_CHARACTERS = 32;

type HistoryStorage = Pick<FileStorage, 'openRead' | 'stat'>;
type PermitRedis = Pick<Redis, 'eval' | 'set'>;

export interface ImageContent {
	image: AuthorizedImage;
	stream: Readable;
}

export interface AdminImagePermit {
	expiresAt: Date;
	permit: string;
}

export interface ImageHistoryServiceOptions {
	now?: () => Date;
	redis: PermitRedis;
	removeQueued?: (jobId: string) => Promise<unknown>;
	repository: HistoryRepository;
	storage: HistoryStorage;
}

function mapRepositoryError(error: HistoryRepositoryError): AppError {
	switch (error.code) {
		case 'DELETE_PENDING':
			return new AppError('DELETE_PENDING', '删除操作正在处理中。', 409);
		case 'INVALID_INPUT':
			return new AppError('INVALID_REQUEST', '请求参数无效。', 400);
		case 'INVALID_STATE':
			return new AppError('INVALID_JOB_STATE', '任务当前状态不允许此操作。', 409);
		case 'NOT_FOUND':
			return new AppError('RESOURCE_NOT_FOUND', '请求的资源不存在。', 404);
		case 'INVARIANT_VIOLATION':
		case 'UNAVAILABLE':
			return new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
	}
}

function throwMapped(error: unknown): never {
	if (error instanceof AppError) throw error;
	if (error instanceof HistoryRepositoryError) throw mapRepositoryError(error);
	throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
}

function checkedNow(source: () => Date): Date {
	const value = source();
	if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
		throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
	}
	return new Date(value.getTime());
}

export function encodeHistoryCursor(cursor: HistoryCursor): string {
	return Buffer.from(
		JSON.stringify({ created_at: cursor.createdAtCursor, id: cursor.id, version: 1 }),
		'utf8'
	).toString('base64url');
}

export function decodeHistoryCursor(value: string | null): HistoryCursor | undefined {
	if (value === null) return undefined;
	if (value.length < 1 || value.length > CURSOR_MAX_LENGTH || !/^[A-Za-z0-9_-]+$/.test(value)) {
		throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
	}
	try {
		const decoded = Buffer.from(value, 'base64url').toString('utf8');
		const parsed = JSON.parse(decoded) as Record<string, unknown>;
		if (
			parsed.version !== 1 ||
			typeof parsed.created_at !== 'string' ||
			typeof parsed.id !== 'string' ||
			Object.keys(parsed).sort().join(',') !== 'created_at,id,version'
		) {
			throw new Error('invalid cursor');
		}
			if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(parsed.created_at)) {
				throw new Error('invalid cursor timestamp');
			}
			const createdAt = new Date(parsed.created_at);
			if (!Number.isFinite(createdAt.getTime()) || `${parsed.created_at.slice(0, 23)}Z` !== createdAt.toISOString()) {
				throw new Error('invalid cursor timestamp');
			}
			return { createdAtCursor: parsed.created_at, id: parsed.id };
	} catch {
		throw new AppError('INVALID_REQUEST', '请求参数无效。', 400);
	}
}

function attemptJson(attempt: HistoryAttempt): Record<string, unknown> {
	return {
		attempt_number: attempt.attemptNumber,
		billing:
			attempt.billingStatus === null
				? null
				: {
					consume_quota: attempt.consumeQuota,
					net_quota: attempt.netQuota,
					refund_quota: attempt.refundQuota,
					status: attempt.billingStatus
				},
		error_code: attempt.errorCode,
		finished_at: attempt.finishedAt?.toISOString() ?? null,
		http_status: attempt.httpStatus,
		id: attempt.id,
		request_id: attempt.requestId,
		started_at: attempt.startedAt.toISOString(),
		status: attempt.status
	};
}

function imageJson(image: HistoryImage): Record<string, unknown> {
	return {
		created_at: image.createdAt.toISOString(),
		expires_at: image.expiresAt?.toISOString() ?? null,
		height: image.height,
		id: image.id,
		mime_type: image.mimeType,
		position: image.position,
		sha256: image.sha256,
		size_bytes: image.sizeBytes,
		width: image.width
	};
}

export function historyTitle(prompt: string | null): string {
	if (prompt === null) return HISTORY_TITLE_FALLBACK;
	const firstContent = prompt
		.split(/\r\n|[\n\r\u2028\u2029]/u)
		.map((line) => line.replace(/\s+/gu, ' ').trim())
		.find((line) => line.length > 0);
	if (!firstContent) return HISTORY_TITLE_FALLBACK;
	const characters = Array.from(firstContent);
	if (characters.length <= HISTORY_TITLE_MAX_CHARACTERS) return firstContent;
	return `${characters.slice(0, HISTORY_TITLE_MAX_CHARACTERS - 1).join('')}…`;
}

export function historySummaryJson(job: HistoryJobSummary): Record<string, unknown> {
	return {
		attempt_count: job.attemptCount,
		cancel_requested_at: job.cancelRequestedAt?.toISOString() ?? null,
		created_at: job.createdAt.toISOString(),
		error: job.errorCode === null ? null : { code: job.errorCode, message: job.errorMessage },
		finished_at: job.finishedAt?.toISOString() ?? null,
		id: job.id,
		image_count: job.imageCount,
		mode: job.mode,
		model: job.model,
		requested_outputs: job.requestedOutputs,
		reserved_bytes: job.reservationBytes,
		status: job.status,
		title: historyTitle(job.prompt),
		updated_at: job.updatedAt.toISOString()
	};
}

export function historyDetailJson(job: HistoryJobDetail): Record<string, unknown> {
	return {
		...historySummaryJson(job),
		attempts: job.attempts.map(attemptJson),
		images: job.images.map(imageJson),
		params: job.params,
		prompt: job.prompt,
		retry_of_job_id: job.retryOfJobId,
		token_id: job.tokenId
	};
}

export function conversationSummaryJson(
	conversation: HistoryConversationSummary
): Record<string, unknown> {
	return {
		created_at: conversation.createdAt.toISOString(),
		id: conversation.conversationId,
		image_count: conversation.imageCount,
		job_count: conversation.jobCount,
		latest_job_id: conversation.latestJobId,
		model: conversation.model,
		status: conversation.status,
		title: historyTitle(conversation.prompt),
		updated_at: conversation.updatedAt.toISOString()
	};
}

function conversationJobJson(job: HistoryConversationJob): Record<string, unknown> {
	return {
		...historySummaryJson(job),
		images: job.images.map(imageJson),
		params: job.params,
		prompt: job.prompt,
		retry_of_job_id: job.retryOfJobId,
		token_id: job.tokenId
	};
}

export function conversationDetailJson(
	conversation: HistoryConversationDetail
): Record<string, unknown> {
	return {
		id: conversation.conversationId,
		jobs: conversation.jobs.map(conversationJobJson)
	};
}

function permitKey(permit: string): string {
	return `${ADMIN_PERMIT_PREFIX}${createHash('sha256').update(permit, 'utf8').digest('hex')}`;
}

function permitValue(adminId: string, imageId: string, requestId: string): string {
	return JSON.stringify({ admin_id: adminId, image_id: imageId, request_id: requestId, version: 1 });
}

function fileExtension(mimeType: string): string {
	switch (mimeType) {
		case 'image/jpeg':
			return 'jpg';
		case 'image/png':
			return 'png';
		case 'image/webp':
			return 'webp';
		default:
			throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
	}
}

export function imageContentResponse(
	content: ImageContent,
	request: Request,
	options: { attachment?: boolean } = {}
): Response {
	const etag = `"${content.image.sha256}"`;
	const candidates = request.headers
		.get('If-None-Match')
		?.split(',')
		.map((value) => value.trim().replace(/^W\//, ''));
	if (candidates?.includes('*') || candidates?.includes(etag)) {
		content.stream.destroy();
		return new Response(null, {
			headers: { 'Cache-Control': 'private, no-cache', ETag: etag },
			status: 304
		});
	}
	const disposition = options.attachment ? 'attachment' : 'inline';
	const extension = fileExtension(content.image.mimeType);
	return new Response(Readable.toWeb(content.stream) as ReadableStream, {
		headers: {
			'Cache-Control': 'private, no-cache',
			'Content-Disposition': `${disposition}; filename="image-${content.image.id}.${extension}"`,
			'Content-Length': String(content.image.sizeBytes),
			'Content-Type': content.image.mimeType,
			ETag: etag,
			'X-Content-Type-Options': 'nosniff'
		}
	});
}

export class ImageHistoryService {
	readonly #now: () => Date;
	readonly #redis: PermitRedis;
	readonly #removeQueued: (jobId: string) => Promise<unknown>;
	readonly #repository: HistoryRepository;
	readonly #storage: HistoryStorage;

	constructor(options: ImageHistoryServiceOptions) {
		this.#now = options.now ?? (() => new Date());
		this.#redis = options.redis;
		this.#removeQueued = options.removeQueued ?? (() => Promise.resolve());
		this.#repository = options.repository;
		this.#storage = options.storage;
	}

	async list(input: {
		cursor?: string;
		limit?: number;
		status?: ImageJobStatus;
		userId: string;
	}): Promise<{ jobs: Record<string, unknown>[]; nextCursor: string | null }> {
		try {
			const page = await this.#repository.list({
				after: decodeHistoryCursor(input.cursor ?? null),
				limit: input.limit,
				status: input.status,
				userId: input.userId
			});
			return {
				jobs: page.items.map(historySummaryJson),
				nextCursor: page.nextCursor ? encodeHistoryCursor(page.nextCursor) : null
			};
		} catch (error) {
			throwMapped(error);
		}
	}

	async listConversations(input: {
		cursor?: string;
		limit?: number;
		userId: string;
	}): Promise<{ conversations: Record<string, unknown>[]; nextCursor: string | null }> {
		try {
			const page = await this.#repository.listConversations({
				after: decodeHistoryCursor(input.cursor ?? null),
				limit: input.limit,
				userId: input.userId
			});
			return {
				conversations: page.items.map(conversationSummaryJson),
				nextCursor: page.nextCursor ? encodeHistoryCursor(page.nextCursor) : null
			};
		} catch (error) {
			throwMapped(error);
		}
	}

	async getConversation(conversationId: string, userId: string): Promise<Record<string, unknown>> {
		try {
			return conversationDetailJson(
				await this.#repository.getConversation(conversationId, userId)
			);
		} catch (error) {
			throwMapped(error);
		}
	}

	async get(jobId: string, userId: string): Promise<Record<string, unknown>> {
		try {
			return historyDetailJson(await this.#repository.get(jobId, userId));
		} catch (error) {
			throwMapped(error);
		}
	}

	async cancel(jobId: string, userId: string): Promise<CancelJobResult> {
		try {
			const result = await this.#repository.cancel(jobId, userId);
			if (result.kind === 'cancelled') {
				try {
					await this.#removeQueued(jobId);
				} catch {
					// PostgreSQL is authoritative; a stale BullMQ entry becomes a no-op.
				}
			}
			return result;
		} catch (error) {
			throwMapped(error);
		}
	}

	async deleteJob(input: {
		jobId: string;
		requestId: string;
		userId: string;
	}): Promise<{ pendingFiles: number }> {
		try {
			const result = await this.#repository.requestJobDelete({
				actorUserId: input.userId,
				jobId: input.jobId,
				requestId: input.requestId,
				userId: input.userId
			});
			if (result.alreadyPending) {
				throw new AppError('DELETE_PENDING', '删除操作正在处理中。', 409);
			}
			return { pendingFiles: result.pendingFiles };
		} catch (error) {
			throwMapped(error);
		}
	}

	async deleteConversation(input: {
		conversationId: string;
		requestId: string;
		userId: string;
	}): Promise<{ pendingFiles: number }> {
		try {
			const result = await this.#repository.requestConversationDelete({
				actorUserId: input.userId,
				conversationId: input.conversationId,
				requestId: input.requestId,
				userId: input.userId
			});
			if (result.alreadyPending) {
				throw new AppError('DELETE_PENDING', '删除操作正在处理中。', 409);
			}
			return { pendingFiles: result.pendingFiles };
		} catch (error) {
			throwMapped(error);
		}
	}

	async deleteImage(input: {
		imageId: string;
		requestId: string;
		userId: string;
	}): Promise<void> {
		try {
			const result = await this.#repository.requestImageDelete({
				actorUserId: input.userId,
				imageId: input.imageId,
				requestId: input.requestId,
				userId: input.userId
			});
			if (result.alreadyPending) {
				throw new AppError('DELETE_PENDING', '删除操作正在处理中。', 409);
			}
		} catch (error) {
			throwMapped(error);
		}
	}

	async openOwnedImage(imageId: string, userId: string): Promise<ImageContent> {
		try {
			return await this.#open(await this.#repository.getOwnedImage(imageId, userId));
		} catch (error) {
			throwMapped(error);
		}
	}

	async createAdminImagePermit(input: {
		adminId: string;
		imageId: string;
		reason: string;
		requestId: string;
	}): Promise<AdminImagePermit> {
		try {
			await this.#repository.getAdminImage(input.imageId);
			// Persist the audit before publishing any usable Redis permit. A Redis
			// failure may leave a conservative audit entry, but can never leave an
			// unaudited permit that an administrator can consume.
			await this.#repository.recordAdminImageAccess({
				actorUserId: input.adminId,
				imageId: input.imageId,
				reason: input.reason,
				requestId: input.requestId
			});
			for (let attempt = 0; attempt < 2; attempt += 1) {
				const permit = randomBytes(32).toString('base64url');
				const key = permitKey(permit);
				const value = permitValue(input.adminId, input.imageId, input.requestId);
				let stored: unknown;
				try {
					stored = await this.#redis.set(key, value, 'EX', ADMIN_PERMIT_TTL_SECONDS, 'NX');
				} catch {
					throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
				}
				if (stored !== 'OK') continue;
				const now = checkedNow(this.#now);
				return {
					expiresAt: new Date(now.getTime() + ADMIN_PERMIT_TTL_SECONDS * 1_000),
					permit
				};
			}
			throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
		} catch (error) {
			throwMapped(error);
		}
	}

	async openAdminImage(input: {
		adminId: string;
		imageId: string;
		permit: string;
	}): Promise<ImageContent> {
		if (!PERMIT_PATTERN.test(input.permit)) {
			throw new AppError('FORBIDDEN', '当前账户无权执行此操作。', 403);
		}
		const key = permitKey(input.permit);
		let value: unknown;
		try {
			value = await this.#redis.eval(
				"local v=redis.call('GET',KEYS[1]); if not v then return nil end; redis.call('DEL',KEYS[1]); return v",
				1,
				key
			);
		} catch {
			throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
		}
		if (typeof value !== 'string') {
			throw new AppError('FORBIDDEN', '当前账户无权执行此操作。', 403);
		}
		try {
			const parsed = JSON.parse(value) as Record<string, unknown>;
				if (
					parsed.version !== 1 ||
					parsed.admin_id !== input.adminId ||
					parsed.image_id !== input.imageId ||
					typeof parsed.request_id !== 'string' ||
					parsed.request_id.length < 1 ||
					parsed.request_id.length > 255 ||
					Object.keys(parsed).sort().join(',') !== 'admin_id,image_id,request_id,version'
				) {
				throw new Error('permit binding mismatch');
			}
		} catch {
			throw new AppError('FORBIDDEN', '当前账户无权执行此操作。', 403);
		}
		try {
			return await this.#open(await this.#repository.getAdminImage(input.imageId));
		} catch (error) {
			throwMapped(error);
		}
	}

	async #open(image: AuthorizedImage): Promise<ImageContent> {
		try {
			const stat = await this.#storage.stat(image.storageKey);
			if (stat.sizeBytes !== image.sizeBytes) {
				throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
			}
			return { image, stream: await this.#storage.openRead(image.storageKey) };
		} catch (error) {
			if (error instanceof AppError) throw error;
			if (error instanceof StorageError && error.code === 'STORAGE_NOT_FOUND') {
				throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
			}
			throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
		}
	}
}
