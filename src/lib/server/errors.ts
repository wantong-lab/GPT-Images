import { json } from '@sveltejs/kit';
import * as z from 'zod';
import {
	REDACTED_VALUE,
	redactSensitiveText,
	safeRequestId
} from './security/sensitive-text';

export type PublicErrorDetails = Record<string, unknown>;

const safeInteger = z.number().int().safe().nonnegative();
const dependencyStatus = z.enum(['ok', 'unavailable', 'unconfigured']);
const parameterName = z.enum([
	'background',
	'images',
	'input_fidelity',
	'mask',
	'model',
	'moderation',
	'n',
	'output_compression',
	'output_format',
	'prompt',
	'quality',
	'size',
	'token_id'
]);

const detailSchemas = {
	dependencies: z.object({
		checks: z.object({
			postgres: dependencyStatus,
			redis: dependencyStatus,
			storage: dependencyStatus
		})
	}),
	invalidParameters: z.object({ fields: z.array(parameterName).max(16) }),
	limit: z.object({
		limit: safeInteger,
		scope: z.enum(['global', 'queued', 'running', 'user']).optional()
	}),
	quota: z.object({
		quota_bytes: safeInteger.nullable().optional(),
		required_bytes: safeInteger.optional(),
		reserved_bytes: safeInteger.optional(),
		temporary_bytes: safeInteger.optional(),
		used_bytes: safeInteger.optional()
	}),
	upload: z.object({ max_bytes: safeInteger.optional() })
} as const;

interface PublicErrorDefinition {
	details?: z.ZodType;
	message: string;
	status: number;
}

const PUBLIC_ERRORS = {
	AUTHENTICATION_REQUIRED: { message: '请先登录。', status: 401 },
	AUTH_REQUIRED: { message: '请先登录。', status: 401 },
	AUTH_SERVICE_UNAVAILABLE: { message: '身份服务暂时不可用。', status: 503 },
	CANDIDATE_OFFER_EXPIRED: { message: 'New API 配对候选已过期，请重新保存配置。', status: 410 },
	CSRF_REJECTED: { message: '请求验证失败。', status: 403 },
	DELETE_PENDING: { message: '删除操作正在处理中。', status: 409 },
	DEPENDENCIES_NOT_READY: {
		details: detailSchemas.dependencies,
		message: '服务依赖未就绪。',
		status: 503
	},
	FORBIDDEN: { message: '当前账户无权执行此操作。', status: 403 },
	IDEMPOTENCY_CONFLICT: { message: '该请求与已有任务冲突。', status: 409 },
	INTEGRATION_CONFLICT: { message: '集成配置已变化，请刷新后重试。', status: 409 },
	INTEGRATION_UNAVAILABLE: { message: 'New API 集成暂时不可用，请稍后重试。', status: 503 },
	INTEGRATION_UNCONFIGURED: { message: 'New API 集成尚未完成配置。', status: 503 },
	INTERNAL_ERROR: { message: '服务器暂时无法处理请求。', status: 500 },
	INVALID_IMAGE: { message: '图片文件无效。', status: 400 },
	INVALID_JOB_STATE: { message: '任务当前状态不允许此操作。', status: 409 },
	INVALID_PARAMETER_COMBINATION: {
		details: detailSchemas.invalidParameters,
		message: '所选参数组合不受支持。',
		status: 422
	},
	INVALID_REQUEST: { message: '请求参数无效。', status: 400 },
	INVALID_SESSION: { message: '会话无效。', status: 401 },
	INVALID_TICKET: { message: '登录凭证无效或已过期。', status: 401 },
	MODEL_ALREADY_EXISTS: { message: '该模型已存在。', status: 409 },
	MODEL_CATALOG_VERSION_CONFLICT: { message: '模型目录已变化，请刷新后重试。', status: 409 },
	MODEL_NOT_ALLOWED: { message: '所选密钥不能使用该模型。', status: 422 },
	PAIRING_BUNDLE_ALREADY_VIEWED: { message: '本次初始化的服务密钥已经查看。', status: 410 },
	PAIRING_SERVICE_UNAVAILABLE: { message: '服务密钥暂时无法读取。', status: 503 },
	QUEUE_LIMIT_REACHED: {
		details: detailSchemas.limit,
		message: '排队或执行中的任务已达到上限。',
		status: 429
	},
	QUOTA_EXCEEDED: {
		details: detailSchemas.quota,
		message: '存储空间不足，请删除历史图片后重试。',
		status: 409
	},
	RESOURCE_NOT_FOUND: { message: '请求的资源不存在。', status: 404 },
	RECOVERY_AUTHENTICATION_REQUIRED: { message: '恢复凭据无效或已过期。', status: 401 },
	RECOVERY_UNAVAILABLE: { message: '当前部署不能进入地址恢复流程。', status: 409 },
	RETRY_INPUTS_UNAVAILABLE: { message: '原任务输入已过期或不可用。', status: 409 },
	SERVICE_PAUSED: { message: '生成服务已暂停。', status: 503 },
	SESSION_EXPIRED: { message: '会话已过期，请重新登录。', status: 401 },
	SETUP_AUTHENTICATION_REQUIRED: { message: '初始化凭据无效或已过期。', status: 401 },
	SETUP_CLOSED: { message: '初始化流程已经关闭。', status: 410 },
	SUBMISSION_OUTCOME_UNKNOWN: {
		message: '任务提交状态暂时无法确认，请使用相同请求重试。',
		status: 503
	},
	SUBMISSION_UNAVAILABLE: { message: '任务提交服务暂时不可用。', status: 503 },
	TOKEN_DISABLED: { message: '所选密钥已被禁用或额度不足。', status: 403 },
	TOKEN_EXPIRED: { message: '所选密钥已过期。', status: 403 },
	TOKEN_IP_NOT_ALLOWED: { message: '当前 Worker 地址不在密钥 IP 白名单中。', status: 403 },
	TOKEN_NOT_FOUND: { message: '所选密钥不存在或不可用。', status: 404 },
	TOKEN_SERVICE_UNAVAILABLE: { message: '密钥服务暂时不可用。', status: 503 },
	UPLOAD_TOO_LARGE: {
		details: detailSchemas.upload,
		message: '上传文件超过大小限制。',
		status: 413
	},
	UPSTREAM_POLICY_REJECTED: { message: '请求未通过服务政策检查。', status: 422 },
	UPSTREAM_RATE_LIMITED: { message: '上游服务请求过于频繁，请稍后重试。', status: 429 },
	UPSTREAM_UNCERTAIN: { message: '上游执行结果暂时无法确认。', status: 502 },
	USER_DISABLED: { message: '当前账户已停用。', status: 403 }
} as const satisfies Record<string, PublicErrorDefinition>;

type PublicErrorCode = keyof typeof PUBLIC_ERRORS;

const SENSITIVE_KEY = /(?:api[_-]?key|authorization|cookie|credential|hmac|key|nonce|password|path|secret|signature|state|ticket|token|url)/i;

function redactPublicText(value: string): string {
	return redactSensitiveText(value.slice(0, 512));
}

function sanitizePublicValue(value: unknown, depth = 0): unknown {
	if (depth > 6) return undefined;
	if (typeof value === 'string') return redactPublicText(value);
	if (typeof value === 'boolean' || value === null) return value;
	if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
	if (Array.isArray(value)) {
		return value
			.slice(0, 50)
			.map((item) => sanitizePublicValue(item, depth + 1))
			.filter((item) => item !== undefined);
	}
	if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
		return undefined;
	}

	const sanitized: PublicErrorDetails = {};
	for (const [key, nested] of Object.entries(value).slice(0, 50)) {
		if (SENSITIVE_KEY.test(key)) {
			sanitized[key] = REDACTED_VALUE;
			continue;
		}
		const safe = sanitizePublicValue(nested, depth + 1);
		if (safe !== undefined) sanitized[key] = safe;
	}
	return sanitized;
}

function definitionFor(code: string): { code: PublicErrorCode; definition: PublicErrorDefinition } {
	if (Object.prototype.hasOwnProperty.call(PUBLIC_ERRORS, code)) {
		const publicCode = code as PublicErrorCode;
		return { code: publicCode, definition: PUBLIC_ERRORS[publicCode] };
	}
	return { code: 'INTERNAL_ERROR', definition: PUBLIC_ERRORS.INTERNAL_ERROR };
}

function publicDetails(definition: PublicErrorDefinition, details: PublicErrorDetails): PublicErrorDetails {
	if (!definition.details) return {};
	const parsed = definition.details.safeParse(details);
	if (!parsed.success) return {};
	const sanitized = sanitizePublicValue(parsed.data);
	return sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)
		? Object.freeze(sanitized as PublicErrorDetails)
		: {};
}

export class AppError extends Error {
	readonly code: string;
	readonly details: PublicErrorDetails;
	readonly status: number;

	constructor(
		code: string,
		_message: string,
		_status?: number,
		details: PublicErrorDetails = {},
		options?: ErrorOptions
	) {
		const resolved = definitionFor(code);
		super(resolved.definition.message, options);
		this.name = 'AppError';
		this.code = resolved.code;
		this.details = publicDetails(resolved.definition, details);
		this.status = resolved.definition.status;
	}
}

export interface PublicError {
	code: string;
	details: PublicErrorDetails;
	message: string;
	request_id: string;
}

export function normalizePublicError(error: unknown): Omit<PublicError, 'request_id'> & { status: number } {
	if (error instanceof AppError) {
		const resolved = definitionFor(error.code);
		return {
			code: resolved.code,
			details: publicDetails(resolved.definition, error.details),
			message: resolved.definition.message,
			status: resolved.definition.status
		};
	}

	return {
		code: 'INTERNAL_ERROR',
		details: {},
		message: '服务器暂时无法处理请求。',
		status: 500
	};
}

export function errorResponse(error: unknown, requestId: string): Response {
	const normalized = normalizePublicError(error);
	const publicRequestId = safeRequestId(requestId);

	return json(
		{
			error: {
				code: normalized.code,
				details: normalized.details,
				message: normalized.message,
				request_id: publicRequestId
			}
		},
		{
			headers: {
				'Cache-Control': 'no-store',
				'X-Request-Id': publicRequestId
			},
			status: normalized.status
		}
	);
}
