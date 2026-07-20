import type { Pool, PoolClient } from 'pg';

import { withTransaction } from '../db/transaction';
import { isSafeExternalText } from '../security/sensitive-text';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const USER_JOB_LOCK_NAMESPACE = 'image-job-user:';
const MAX_HISTORY_LIMIT = 100;
const MAX_DB_BIGINT = 9_223_372_036_854_775_807n;

export const IMAGE_JOB_STATUSES = [
	'cancelled',
	'failed',
	'processing',
	'queued',
	'succeeded',
	'uncertain'
] as const;

export type ImageJobStatus = (typeof IMAGE_JOB_STATUSES)[number];

export type HistoryRepositoryErrorCode =
	| 'DELETE_PENDING'
	| 'INVALID_INPUT'
	| 'INVALID_STATE'
	| 'INVARIANT_VIOLATION'
	| 'NOT_FOUND'
	| 'UNAVAILABLE';

export class HistoryRepositoryError extends Error {
	constructor(
		readonly code: HistoryRepositoryErrorCode,
		message: string,
		cause?: unknown
	) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = 'HistoryRepositoryError';
	}
}

export interface HistoryCursor {
	createdAtCursor: string;
	id: string;
}

export interface ListHistoryInput {
	after?: HistoryCursor;
	limit?: number;
	status?: ImageJobStatus;
	userId: string;
}

export interface HistoryJobSummary {
	attemptCount: number;
	cancelRequestedAt: Date | null;
	createdAt: Date;
	errorCode: string | null;
	errorMessage: string | null;
	finishedAt: Date | null;
	id: string;
	imageCount: number;
	mode: 'edit' | 'generation';
	model: string;
	prompt: string | null;
	requestedOutputs: number;
	reservationBytes: number;
	status: ImageJobStatus;
	updatedAt: Date;
}

export interface HistoryPage {
	items: HistoryJobSummary[];
	nextCursor: HistoryCursor | null;
}

export interface HistoryConversationSummary {
	conversationId: string;
	createdAt: Date;
	imageCount: number;
	jobCount: number;
	latestJobId: string;
	model: string;
	prompt: string | null;
	status: ImageJobStatus;
	updatedAt: Date;
}

export interface HistoryConversationJob extends HistoryJobSummary {
	images: HistoryImage[];
	params: Readonly<Record<string, unknown>> | null;
	retryOfJobId: string | null;
	tokenId: number;
}

export interface HistoryConversationDetail {
	conversationId: string;
	jobs: HistoryConversationJob[];
}

export interface HistoryConversationPage {
	items: HistoryConversationSummary[];
	nextCursor: HistoryCursor | null;
}

export interface HistoryAttempt {
	attemptNumber: number;
	billingStatus: 'found' | 'not_found' | 'pending' | null;
	consumeQuota: number | null;
	errorCode: string | null;
	finishedAt: Date | null;
	httpStatus: number | null;
	id: string;
	netQuota: number | null;
	refundQuota: number | null;
	requestId: string | null;
	startedAt: Date;
	status: 'failed' | 'not_forwarded' | 'started' | 'succeeded' | 'uncertain';
}

export interface HistoryImage {
	createdAt: Date;
	expiresAt: Date | null;
	height: number;
	id: string;
	mimeType: string;
	position: number;
	sha256: string;
	sizeBytes: number;
	width: number;
}

export interface HistoryJobDetail extends HistoryJobSummary {
	attempts: HistoryAttempt[];
	images: HistoryImage[];
	params: Readonly<Record<string, unknown>> | null;
	retryOfJobId: string | null;
	tokenId: number;
}

export interface AuthorizedImage {
	height: number;
	id: string;
	jobId: string;
	mimeType: string;
	sha256: string;
	sizeBytes: number;
	storageKey: string;
	userId: string;
	width: number;
}

export type CancelJobResult =
	| Readonly<{ kind: 'cancelled'; status: 'cancelled' }>
	| Readonly<{ kind: 'requested'; status: 'processing'; mayBeBilled: true }>;

export interface DeleteRequestResult {
	alreadyPending: boolean;
	pendingFiles: number;
}

interface JobSummaryRow {
	attempt_count: number;
	cancel_requested_at: Date | null;
	created_at: Date;
	created_cursor: string;
	error_code: string | null;
	error_message: string | null;
	finished_at: Date | null;
	id: string;
	image_count: string;
	mode: 'edit' | 'generation';
	model: string;
	prompt: string | null;
	requested_outputs: number;
	reservation_bytes: string;
	status: ImageJobStatus;
	updated_at: Date;
}

interface JobDetailRow extends JobSummaryRow {
	params: unknown;
	retry_of_job_id: string | null;
	token_id: string;
}

interface ConversationSummaryRow {
	conversation_created_at: Date;
	conversation_id: string;
	conversation_updated_at: Date;
	image_count: string;
	job_count: string;
	latest_job_id: string;
	model: string;
	prompt: string | null;
	status: ImageJobStatus;
	updated_cursor: string;
}

interface ConversationImageRow extends ImageRow {
	job_id: string;
}

interface AttemptRow {
	attempt_number: number;
	billing_status: 'found' | 'not_found' | 'pending' | null;
	consume_quota: string | null;
	error_code: string | null;
	finished_at: Date | null;
	http_status: number | null;
	id: string;
	net_quota: string | null;
	refund_quota: string | null;
	request_id: string | null;
	started_at: Date;
	status: HistoryAttempt['status'];
}

interface ImageRow {
	created_at: Date;
	expires_at: Date | null;
	height: number;
	id: string;
	mime_type: string;
	position: number;
	sha256: Buffer;
	size_bytes: string;
	width: number;
}

interface AuthorizedImageRow extends ImageRow {
	delete_state: 'active' | 'deleted' | 'error' | 'pending';
	job_id: string;
	storage_key: string | null;
	user_id: string;
}

interface CancelJobRow {
	id: string;
	reservation_bytes: string;
	status: ImageJobStatus;
	user_id: string;
}

interface AccountRow {
	reserved_bytes: string;
	result_bytes: string;
	temporary_bytes: string;
}

interface QuotaRow {
	mode: 'fixed' | 'inherit' | 'unlimited';
	quota_bytes: string | null;
}

interface DeleteJobRow {
	hidden_at: Date | null;
	id: string;
	status: ImageJobStatus;
	user_id: string;
}

interface DeleteConversationJobRow extends DeleteJobRow {
	conversation_id: string;
}

function invalid(message: string): HistoryRepositoryError {
	return new HistoryRepositoryError('INVALID_INPUT', message);
}

function invariant(message: string): HistoryRepositoryError {
	return new HistoryRepositoryError('INVARIANT_VIOLATION', message);
}

function unavailable(error: unknown): HistoryRepositoryError {
	return new HistoryRepositoryError('UNAVAILABLE', 'History repository is unavailable', error);
}

function normalizeError(error: unknown): HistoryRepositoryError {
	return error instanceof HistoryRepositoryError ? error : unavailable(error);
}

function uuid(value: string, field: string): string {
	if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw invalid(`${field} is invalid`);
	return value;
}

function historyStatus(value: unknown): ImageJobStatus {
	if (!IMAGE_JOB_STATUSES.includes(value as ImageJobStatus)) throw invariant('job status is invalid');
	return value as ImageJobStatus;
}

function historyCursorTimestamp(value: unknown): string {
	if (
		typeof value !== 'string' ||
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value)
	) {
		throw invalid('cursor timestamp is invalid');
	}
	const parsed = new Date(value);
	if (!Number.isFinite(parsed.getTime()) || `${value.slice(0, 23)}Z` !== parsed.toISOString()) {
		throw invalid('cursor timestamp is invalid');
	}
	return value;
}

function limit(value: number | undefined): number {
	const selected = value ?? 30;
	if (!Number.isSafeInteger(selected) || selected < 1 || selected > MAX_HISTORY_LIMIT) {
		throw invalid('limit is invalid');
	}
	return selected;
}

function nonNegativeBigInt(value: string, field: string): bigint {
	if (!/^(?:0|[1-9]\d*)$/.test(value)) throw invariant(`${field} is invalid`);
	const parsed = BigInt(value);
	if (parsed > MAX_DB_BIGINT) throw invariant(`${field} is outside PostgreSQL bigint range`);
	return parsed;
}

function safeNumber(value: string, field: string): number {
	const parsed = nonNegativeBigInt(value, field);
	if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) throw invariant(`${field} exceeds the safe integer range`);
	return Number(parsed);
}

function optionalSafeNumber(value: string | null, field: string): number | null {
	return value === null ? null : safeNumber(value, field);
}

function jsonObject(value: unknown): Readonly<Record<string, unknown>> | null {
	if (value === null) return null;
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw invariant('job params are invalid');
	return value as Readonly<Record<string, unknown>>;
}

function mapSummary(row: JobSummaryRow): HistoryJobSummary {
	return {
		attemptCount: row.attempt_count,
		cancelRequestedAt: row.cancel_requested_at,
		createdAt: row.created_at,
		errorCode: row.error_code,
		errorMessage: row.error_message,
		finishedAt: row.finished_at,
		id: row.id,
		imageCount: safeNumber(row.image_count, 'image count'),
		mode: row.mode,
		model: row.model,
		prompt: row.prompt,
		requestedOutputs: row.requested_outputs,
		reservationBytes: safeNumber(row.reservation_bytes, 'job reservation'),
		status: historyStatus(row.status),
		updatedAt: row.updated_at
	};
}

function mapConversationSummary(row: ConversationSummaryRow): HistoryConversationSummary {
	return {
		conversationId: row.conversation_id,
		createdAt: row.conversation_created_at,
		imageCount: safeNumber(row.image_count, 'conversation image count'),
		jobCount: safeNumber(row.job_count, 'conversation job count'),
		latestJobId: row.latest_job_id,
		model: row.model,
		prompt: row.prompt,
		status: historyStatus(row.status),
		updatedAt: row.conversation_updated_at
	};
}

function mapAttempt(row: AttemptRow): HistoryAttempt {
	return {
		attemptNumber: row.attempt_number,
		billingStatus: row.billing_status,
		consumeQuota: optionalSafeNumber(row.consume_quota, 'consume quota'),
		errorCode: row.error_code,
		finishedAt: row.finished_at,
		httpStatus: row.http_status,
		id: row.id,
		netQuota: optionalSafeNumber(row.net_quota, 'net quota'),
		refundQuota: optionalSafeNumber(row.refund_quota, 'refund quota'),
		requestId: row.request_id,
		startedAt: row.started_at,
		status: row.status
	};
}

function mapImage(row: ImageRow): HistoryImage {
	if (!(row.sha256 instanceof Uint8Array) || row.sha256.byteLength !== 32) {
		throw invariant('image digest is invalid');
	}
	return {
		createdAt: row.created_at,
		expiresAt: row.expires_at,
		height: row.height,
		id: row.id,
		mimeType: row.mime_type,
		position: row.position,
		sha256: Buffer.from(row.sha256).toString('hex'),
		sizeBytes: safeNumber(row.size_bytes, 'image size'),
		width: row.width
	};
}

async function lockUser(client: PoolClient, userId: string): Promise<void> {
	await client.query(
		`SELECT pg_advisory_xact_lock(
		   hashtextextended($2 || $1::uuid::text, 0)
		 )`,
		[userId, USER_JOB_LOCK_NAMESPACE]
	);
}

async function accountPolicy(
	client: PoolClient,
	userId: string
): Promise<{ account: AccountRow; effectiveQuota: bigint | null }> {
	const accountResult = await client.query<AccountRow>(
		`SELECT result_bytes::text, temporary_bytes::text, reserved_bytes::text
		 FROM storage_accounts
		 WHERE user_id = $1
		 FOR UPDATE`,
		[userId]
	);
	const account = accountResult.rows[0];
	if (!account) throw invariant('storage account is missing');
	const quotaResult = await client.query<QuotaRow>(
		`SELECT mode, quota_bytes::text
		 FROM user_storage_quotas
		 WHERE user_id = $1
		 FOR SHARE`,
		[userId]
	);
	const quota = quotaResult.rows[0];
	if (quota?.mode === 'unlimited') return { account, effectiveQuota: null };
	if (quota?.mode === 'fixed') {
		if (quota.quota_bytes === null) throw invariant('fixed quota is missing');
		return { account, effectiveQuota: nonNegativeBigInt(quota.quota_bytes, 'fixed quota') };
	}
	const setting = await client.query<{ value: unknown }>(
		"SELECT value FROM app_settings WHERE key = 'default_quota_bytes' FOR SHARE"
	);
	const value = setting.rows[0]?.value;
	if (!Number.isSafeInteger(value) || (value as number) < 0) throw invariant('default quota is invalid');
	return { account, effectiveQuota: BigInt(value as number) };
}

async function updateReservedAccount(
	client: PoolClient,
	userId: string,
	releaseBytes: bigint
): Promise<void> {
	const { account, effectiveQuota } = await accountPolicy(client, userId);
	const resultBytes = nonNegativeBigInt(account.result_bytes, 'account result bytes');
	const temporaryBytes = nonNegativeBigInt(account.temporary_bytes, 'account temporary bytes');
	const reservedBytes = nonNegativeBigInt(account.reserved_bytes, 'account reserved bytes');
	if (reservedBytes < releaseBytes) throw invariant('account reservation is lower than the job reservation');
	const nextReserved = reservedBytes - releaseBytes;
	const total = resultBytes + temporaryBytes + nextReserved;
	if (total > MAX_DB_BIGINT) throw invariant('storage account total overflows');
	const overQuota = effectiveQuota === null ? false : total > effectiveQuota;
	const updated = await client.query(
		`UPDATE storage_accounts
		 SET reserved_bytes = $2::bigint, over_quota = $3
		 WHERE user_id = $1 AND reserved_bytes >= $4::bigint`,
		[userId, nextReserved.toString(), overQuota, releaseBytes.toString()]
	);
	if (updated.rowCount !== 1) throw invariant('storage account changed while locked');
}

async function insertAudit(
	client: PoolClient,
	input: {
		action: string;
		actorUserId: string | null;
		reason?: string | null;
		requestId: string;
		targetId: string;
		targetType: 'conversation' | 'image' | 'job';
	}
): Promise<void> {
	await client.query(
		`INSERT INTO audit_logs
		 (actor_user_id, action, target_type, target_id, reason, request_id)
		 VALUES ($1, $2, $3, $4, $5, $6)`,
		[
			input.actorUserId,
			input.action,
			input.targetType,
			input.targetId,
			input.reason ?? null,
			input.requestId
		]
	);
}

export class HistoryRepository {
	constructor(
		private readonly pool: Pool,
		private readonly now: () => Date = () => new Date()
	) {}

	async list(input: ListHistoryInput): Promise<HistoryPage> {
		const userId = uuid(input.userId, 'userId');
		const selectedLimit = limit(input.limit);
		const status = input.status === undefined ? null : historyStatus(input.status);
		const after = input.after;
		if (after) {
			uuid(after.id, 'cursor id');
			historyCursorTimestamp(after.createdAtCursor);
		}
		try {
			const result = await this.pool.query<JobSummaryRow>(
					`SELECT j.id, j.status, j.mode, j.model, j.prompt, j.requested_outputs,
					        j.reservation_bytes::text, j.attempt_count, j.error_code, j.error_message,
					        j.cancel_requested_at, j.finished_at, j.created_at, j.updated_at,
					        to_char(j.created_at AT TIME ZONE 'UTC',
					                'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_cursor,
				        (SELECT count(*)::text
				         FROM generated_images i
				         WHERE i.job_id = j.id AND i.delete_state = 'active') AS image_count
				 FROM image_jobs j
				 WHERE j.user_id = $1 AND j.hidden_at IS NULL
				   AND ($2::text IS NULL OR j.status = $2)
				   AND (
				     $3::timestamptz IS NULL
				     OR (j.created_at, j.id) < ($3::timestamptz, $4::uuid)
				   )
				 ORDER BY j.created_at DESC, j.id DESC
				 LIMIT $5`,
					[userId, status, after?.createdAtCursor ?? null, after?.id ?? null, selectedLimit + 1]
			);
			const hasMore = result.rows.length > selectedLimit;
			const rows = hasMore ? result.rows.slice(0, selectedLimit) : result.rows;
			const items = rows.map(mapSummary);
				const last = hasMore ? rows.at(-1) : undefined;
				return {
					items,
					nextCursor: last
						? { createdAtCursor: historyCursorTimestamp(last.created_cursor), id: last.id }
						: null
			};
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async listConversations(input: Omit<ListHistoryInput, 'status'>): Promise<HistoryConversationPage> {
		const userId = uuid(input.userId, 'userId');
		const selectedLimit = limit(input.limit);
		const after = input.after;
		if (after) {
			uuid(after.id, 'cursor id');
			historyCursorTimestamp(after.createdAtCursor);
		}
		try {
			const result = await this.pool.query<ConversationSummaryRow>(
				`WITH image_counts AS (
				   SELECT job_id, count(*)::bigint AS image_count
				   FROM generated_images
				   WHERE delete_state = 'active'
				   GROUP BY job_id
				 ), conversation_rollups AS (
				   SELECT j.conversation_id,
				          min(j.created_at) AS conversation_created_at,
				          max(j.created_at) AS conversation_updated_at,
				          count(*)::text AS job_count,
				          COALESCE(sum(i.image_count), 0)::text AS image_count,
				          COALESCE(
				            (array_agg(j.id ORDER BY j.created_at DESC, j.id DESC)
				               FILTER (WHERE j.status IN ('queued', 'processing')))[1],
				            (array_agg(j.id ORDER BY j.created_at DESC, j.id DESC))[1]
				          ) AS latest_job_id,
				          COALESCE(
				            (array_agg(j.status ORDER BY j.created_at DESC, j.id DESC)
				               FILTER (WHERE j.status IN ('queued', 'processing')))[1],
				            (array_agg(j.status ORDER BY j.created_at DESC, j.id DESC))[1]
				          ) AS status,
				          (array_agg(j.model ORDER BY j.created_at DESC, j.id DESC))[1] AS model,
				          (array_agg(j.prompt ORDER BY j.created_at, j.id)
				             FILTER (WHERE j.prompt IS NOT NULL))[1] AS prompt
				   FROM image_jobs j
				   LEFT JOIN image_counts i ON i.job_id = j.id
				   WHERE j.user_id = $1 AND j.hidden_at IS NULL
				   GROUP BY j.conversation_id
				 )
				 SELECT conversation_id, conversation_created_at, conversation_updated_at,
				        job_count, image_count, latest_job_id, status, model, prompt,
				        to_char(conversation_updated_at AT TIME ZONE 'UTC',
				                'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_cursor
				 FROM conversation_rollups
				 WHERE $2::timestamptz IS NULL
				    OR (conversation_updated_at, conversation_id) < ($2::timestamptz, $3::uuid)
				 ORDER BY conversation_updated_at DESC, conversation_id DESC
				 LIMIT $4`,
				[userId, after?.createdAtCursor ?? null, after?.id ?? null, selectedLimit + 1]
			);
			const hasMore = result.rows.length > selectedLimit;
			const rows = hasMore ? result.rows.slice(0, selectedLimit) : result.rows;
			const last = hasMore ? rows.at(-1) : undefined;
			return {
				items: rows.map(mapConversationSummary),
				nextCursor: last
					? {
						createdAtCursor: historyCursorTimestamp(last.updated_cursor),
						id: last.conversation_id
					}
					: null
			};
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async getConversation(
		conversationIdValue: string,
		userIdValue: string
	): Promise<HistoryConversationDetail> {
		const conversationId = uuid(conversationIdValue, 'conversationId');
		const userId = uuid(userIdValue, 'userId');
		try {
			const [jobResult, imageResult] = await Promise.all([
				this.pool.query<JobDetailRow>(
					`SELECT j.id, j.status, j.mode, j.model, j.token_id::text, j.prompt, j.params,
					        j.requested_outputs, j.reservation_bytes::text, j.retry_of_job_id,
					        j.attempt_count, j.error_code, j.error_message, j.cancel_requested_at,
					        j.finished_at, j.created_at, j.updated_at,
					        to_char(j.created_at AT TIME ZONE 'UTC',
					                'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_cursor,
					        (SELECT count(*)::text FROM generated_images i
					         WHERE i.job_id = j.id AND i.delete_state = 'active') AS image_count
					 FROM image_jobs j
					 WHERE j.conversation_id = $1 AND j.user_id = $2 AND j.hidden_at IS NULL
					 ORDER BY j.created_at, j.id`,
					[conversationId, userId]
				),
				this.pool.query<ConversationImageRow>(
					`SELECT job_id, id, position, mime_type, size_bytes::text, width, height,
					        sha256, expires_at, created_at
					 FROM generated_images
					 WHERE user_id = $1 AND delete_state = 'active'
					   AND job_id IN (
					     SELECT id FROM image_jobs
					     WHERE conversation_id = $2 AND user_id = $1 AND hidden_at IS NULL
					   )
					 ORDER BY job_id, position`,
					[userId, conversationId]
				)
			]);
			if (jobResult.rows.length === 0) {
				throw new HistoryRepositoryError('NOT_FOUND', 'Conversation was not found');
			}
			const imagesByJob = new Map<string, HistoryImage[]>();
			for (const row of imageResult.rows) {
				const images = imagesByJob.get(row.job_id) ?? [];
				images.push(mapImage(row));
				imagesByJob.set(row.job_id, images);
			}
			return {
				conversationId,
				jobs: jobResult.rows.map((row) => ({
					...mapSummary(row),
					images: imagesByJob.get(row.id) ?? [],
					params: jsonObject(row.params),
					retryOfJobId: row.retry_of_job_id,
					tokenId: safeNumber(row.token_id, 'token ID')
				}))
			};
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async get(jobIdValue: string, userIdValue: string): Promise<HistoryJobDetail> {
		const jobId = uuid(jobIdValue, 'jobId');
		const userId = uuid(userIdValue, 'userId');
		try {
			const jobResult = await this.pool.query<JobDetailRow>(
					`SELECT j.id, j.status, j.mode, j.model, j.token_id::text, j.prompt, j.params,
					        j.requested_outputs, j.reservation_bytes::text, j.retry_of_job_id,
					        j.attempt_count, j.error_code, j.error_message, j.cancel_requested_at,
					        j.finished_at, j.created_at, j.updated_at,
					        to_char(j.created_at AT TIME ZONE 'UTC',
					                'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_cursor,
				        (SELECT count(*)::text
				         FROM generated_images i
				         WHERE i.job_id = j.id AND i.delete_state = 'active') AS image_count
				 FROM image_jobs j
				 WHERE j.id = $1 AND j.user_id = $2 AND j.hidden_at IS NULL`,
				[jobId, userId]
			);
			const row = jobResult.rows[0];
			if (!row) throw new HistoryRepositoryError('NOT_FOUND', 'Job was not found');
			const [attemptResult, imageResult] = await Promise.all([
				this.pool.query<AttemptRow>(
					`SELECT a.id, a.attempt_number, a.request_id, a.status, a.http_status,
					        a.error_code, a.started_at, a.finished_at,
					        b.status AS billing_status, b.consume_quota::text,
					        b.refund_quota::text, b.net_quota::text
					 FROM job_attempts a
					 LEFT JOIN job_billing_records b ON b.attempt_id = a.id
					 WHERE a.job_id = $1
					 ORDER BY a.attempt_number`,
					[jobId]
				),
				this.pool.query<ImageRow>(
					`SELECT id, position, mime_type, size_bytes::text, width, height,
					        sha256, expires_at, created_at
					 FROM generated_images
					 WHERE job_id = $1 AND user_id = $2 AND delete_state = 'active'
					 ORDER BY position`,
					[jobId, userId]
				)
			]);
			return {
				...mapSummary(row),
				attempts: attemptResult.rows.map(mapAttempt),
				images: imageResult.rows.map(mapImage),
				params: jsonObject(row.params),
				prompt: row.prompt,
				retryOfJobId: row.retry_of_job_id,
				tokenId: safeNumber(row.token_id, 'token ID')
			};
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async getOwnedImage(imageIdValue: string, userIdValue: string): Promise<AuthorizedImage> {
		return this.getImage(imageIdValue, userIdValue);
	}

	async getAdminImage(imageIdValue: string): Promise<AuthorizedImage> {
		return this.getImage(imageIdValue, null);
	}

	private async getImage(imageIdValue: string, userIdValue: string | null): Promise<AuthorizedImage> {
		const imageId = uuid(imageIdValue, 'imageId');
		const userId = userIdValue === null ? null : uuid(userIdValue, 'userId');
		try {
			const result = await this.pool.query<AuthorizedImageRow>(
				`SELECT id, job_id, user_id, position, storage_key, mime_type,
				        size_bytes::text, width, height, sha256, expires_at, created_at,
				        delete_state
				 FROM generated_images
				 WHERE id = $1 AND ($2::uuid IS NULL OR user_id = $2)`,
				[imageId, userId]
			);
			const row = result.rows[0];
			if (!row || row.delete_state === 'deleted') {
				throw new HistoryRepositoryError('NOT_FOUND', 'Image was not found');
			}
			if (row.delete_state !== 'active') {
				throw new HistoryRepositoryError('DELETE_PENDING', 'Image deletion is pending');
			}
			if (!row.storage_key) throw invariant('active image storage key is missing');
			const image = mapImage(row);
			return {
				height: image.height,
				id: row.id,
				jobId: row.job_id,
				mimeType: image.mimeType,
				sha256: image.sha256,
				sizeBytes: image.sizeBytes,
				storageKey: row.storage_key,
				userId: row.user_id,
				width: image.width
			};
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async cancel(jobIdValue: string, userIdValue: string): Promise<CancelJobResult> {
		const jobId = uuid(jobIdValue, 'jobId');
		const userId = uuid(userIdValue, 'userId');
		const now = this.now();
		if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw invalid('clock is invalid');
		try {
			return await withTransaction(this.pool, async (client) => {
				await lockUser(client, userId);
				const jobResult = await client.query<CancelJobRow>(
					`SELECT id, user_id, status, reservation_bytes::text
					 FROM image_jobs
					 WHERE id = $1 AND user_id = $2
					 FOR UPDATE`,
					[jobId, userId]
				);
				const job = jobResult.rows[0];
				if (!job) throw new HistoryRepositoryError('NOT_FOUND', 'Job was not found');
				if (job.status === 'queued') {
					const reservation = nonNegativeBigInt(job.reservation_bytes, 'job reservation');
					await updateReservedAccount(client, userId, reservation);
					const updated = await client.query(
						`UPDATE image_jobs
						 SET status = 'cancelled', reservation_bytes = 0,
						     cancel_requested_at = COALESCE(cancel_requested_at, $3),
						     worker_lease_id = NULL, lease_expires_at = NULL,
						     finished_at = $3
						 WHERE id = $1 AND user_id = $2 AND status = 'queued'`,
						[jobId, userId, now]
					);
					if (updated.rowCount !== 1) throw invariant('queued job changed while locked');
					await client.query(
						`UPDATE job_input_files
						 SET expires_at = COALESCE(expires_at, $2::timestamptz + interval '24 hours')
						 WHERE job_id = $1 AND delete_state <> 'deleted'`,
						[jobId, now]
					);
					return { kind: 'cancelled', status: 'cancelled' };
				}
				if (job.status === 'processing') {
					await client.query(
						`UPDATE image_jobs
						 SET cancel_requested_at = COALESCE(cancel_requested_at, $3)
						 WHERE id = $1 AND user_id = $2 AND status = 'processing'`,
						[jobId, userId, now]
					);
					return { kind: 'requested', mayBeBilled: true, status: 'processing' };
				}
				throw new HistoryRepositoryError('INVALID_STATE', 'Terminal job cannot be cancelled');
			});
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async requestJobDelete(input: {
		actorUserId: string;
		jobId: string;
		requestId: string;
		userId: string;
	}): Promise<DeleteRequestResult> {
		const actorUserId = uuid(input.actorUserId, 'actorUserId');
		const jobId = uuid(input.jobId, 'jobId');
		const userId = uuid(input.userId, 'userId');
		if (input.requestId.length < 1 || input.requestId.length > 255) throw invalid('requestId is invalid');
		const now = this.now();
		try {
			return await withTransaction(this.pool, async (client) => {
				await lockUser(client, userId);
				const jobResult = await client.query<DeleteJobRow>(
					`SELECT id, user_id, status, hidden_at
					 FROM image_jobs
					 WHERE id = $1 AND user_id = $2
					 FOR UPDATE`,
					[jobId, userId]
				);
				const job = jobResult.rows[0];
				if (!job) throw new HistoryRepositoryError('NOT_FOUND', 'Job was not found');
				if (job.status === 'queued' || job.status === 'processing') {
					throw new HistoryRepositoryError('INVALID_STATE', 'Active job cannot be deleted');
				}
				if (job.hidden_at !== null) {
					const pending = await client.query<{ count: string }>(
						`SELECT (
						   (SELECT count(*) FROM generated_images
						    WHERE job_id = $1 AND delete_state <> 'deleted')
						   +
						   (SELECT count(*) FROM job_input_files
						    WHERE job_id = $1 AND delete_state <> 'deleted')
						 )::text AS count`,
						[jobId]
					);
					return {
						alreadyPending: true,
						pendingFiles: safeNumber(pending.rows[0]?.count ?? '0', 'pending file count')
					};
				}
				await client.query(
					`UPDATE image_jobs SET hidden_at = $3
					 WHERE id = $1 AND user_id = $2 AND hidden_at IS NULL`,
					[jobId, userId, now]
				);
				await client.query(
					`UPDATE generated_images
					 SET delete_state = 'pending', next_cleanup_at = $2,
					     cleanup_lease_id = NULL, cleanup_lease_expires_at = NULL,
					     updated_at = $2
					 WHERE job_id = $1 AND delete_state IN ('active', 'error')`,
					[jobId, now]
				);
				await client.query(
					`UPDATE job_input_files
					 SET delete_state = 'pending', next_cleanup_at = $2,
					     cleanup_lease_id = NULL, cleanup_lease_expires_at = NULL,
					     updated_at = $2
					 WHERE job_id = $1 AND delete_state IN ('active', 'error')`,
					[jobId, now]
				);
				const pendingResult = await client.query<{ count: string }>(
					`SELECT (
					   (SELECT count(*) FROM generated_images
					    WHERE job_id = $1 AND delete_state <> 'deleted')
					   +
					   (SELECT count(*) FROM job_input_files
					    WHERE job_id = $1 AND delete_state <> 'deleted')
					 )::text AS count`,
					[jobId]
				);
				const pendingFiles = safeNumber(
					pendingResult.rows[0]?.count ?? '0',
					'pending file count'
				);
				if (pendingFiles === 0) {
					await client.query(
						`UPDATE image_jobs SET prompt = NULL, params = NULL
						 WHERE id = $1 AND hidden_at IS NOT NULL`,
						[jobId]
					);
				}
				await insertAudit(client, {
					action: 'job.delete',
					actorUserId,
					requestId: input.requestId,
					targetId: jobId,
					targetType: 'job'
				});
				return { alreadyPending: false, pendingFiles };
			});
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async requestConversationDelete(input: {
		actorUserId: string;
		conversationId: string;
		requestId: string;
		userId: string;
	}): Promise<DeleteRequestResult> {
		const actorUserId = uuid(input.actorUserId, 'actorUserId');
		const conversationId = uuid(input.conversationId, 'conversationId');
		const userId = uuid(input.userId, 'userId');
		if (input.requestId.length < 1 || input.requestId.length > 255) {
			throw invalid('requestId is invalid');
		}
		const now = this.now();
		try {
			return await withTransaction(this.pool, async (client) => {
				await lockUser(client, userId);
				const jobResult = await client.query<DeleteConversationJobRow>(
					`SELECT id, conversation_id, user_id, status, hidden_at
					 FROM image_jobs
					 WHERE conversation_id = $1 AND user_id = $2
					 ORDER BY created_at, id
					 FOR UPDATE`,
					[conversationId, userId]
				);
				if (jobResult.rows.length === 0) {
					throw new HistoryRepositoryError('NOT_FOUND', 'Conversation was not found');
				}
				const visible = jobResult.rows.filter((job) => job.hidden_at === null);
				if (visible.some((job) => job.status === 'queued' || job.status === 'processing')) {
					throw new HistoryRepositoryError('INVALID_STATE', 'Active conversation cannot be deleted');
				}
				const jobIds = jobResult.rows.map((job) => job.id);
				if (visible.length === 0) {
					const pending = await client.query<{ count: string }>(
						`SELECT (
						   (SELECT count(*) FROM generated_images
						    WHERE job_id = ANY($1::uuid[]) AND delete_state <> 'deleted')
						   +
						   (SELECT count(*) FROM job_input_files
						    WHERE job_id = ANY($1::uuid[]) AND delete_state <> 'deleted')
						 )::text AS count`,
						[jobIds]
					);
					return {
						alreadyPending: true,
						pendingFiles: safeNumber(
							pending.rows[0]?.count ?? '0',
							'pending file count'
						)
					};
				}
				await client.query(
					`UPDATE image_jobs SET hidden_at = $3
					 WHERE conversation_id = $1 AND user_id = $2 AND hidden_at IS NULL`,
					[conversationId, userId, now]
				);
				await client.query(
					`UPDATE generated_images
					 SET delete_state = 'pending', next_cleanup_at = $2,
					     cleanup_lease_id = NULL, cleanup_lease_expires_at = NULL,
					     updated_at = $2
					 WHERE job_id = ANY($1::uuid[]) AND delete_state IN ('active', 'error')`,
					[jobIds, now]
				);
				await client.query(
					`UPDATE job_input_files
					 SET delete_state = 'pending', next_cleanup_at = $2,
					     cleanup_lease_id = NULL, cleanup_lease_expires_at = NULL,
					     updated_at = $2
					 WHERE job_id = ANY($1::uuid[]) AND delete_state IN ('active', 'error')`,
					[jobIds, now]
				);
				const pendingResult = await client.query<{ count: string }>(
					`SELECT (
					   (SELECT count(*) FROM generated_images
					    WHERE job_id = ANY($1::uuid[]) AND delete_state <> 'deleted')
					   +
					   (SELECT count(*) FROM job_input_files
					    WHERE job_id = ANY($1::uuid[]) AND delete_state <> 'deleted')
					 )::text AS count`,
					[jobIds]
				);
				const pendingFiles = safeNumber(
					pendingResult.rows[0]?.count ?? '0',
					'pending file count'
				);
				if (pendingFiles === 0) {
					await client.query(
						`UPDATE image_jobs SET prompt = NULL, params = NULL
						 WHERE conversation_id = $1 AND user_id = $2 AND hidden_at IS NOT NULL`,
						[conversationId, userId]
					);
				}
				await insertAudit(client, {
					action: 'conversation.delete',
					actorUserId,
					requestId: input.requestId,
					targetId: conversationId,
					targetType: 'conversation'
				});
				return { alreadyPending: false, pendingFiles };
			});
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async requestImageDelete(input: {
		actorUserId: string;
		imageId: string;
		requestId: string;
		userId: string;
	}): Promise<DeleteRequestResult> {
		const actorUserId = uuid(input.actorUserId, 'actorUserId');
		const imageId = uuid(input.imageId, 'imageId');
		const userId = uuid(input.userId, 'userId');
		if (input.requestId.length < 1 || input.requestId.length > 255) throw invalid('requestId is invalid');
		const now = this.now();
		try {
			return await withTransaction(this.pool, async (client) => {
				await lockUser(client, userId);
				const imageResult = await client.query<AuthorizedImageRow>(
					`SELECT id, job_id, user_id, position, storage_key, mime_type,
					        size_bytes::text, width, height, sha256, expires_at, created_at,
					        delete_state
					 FROM generated_images
					 WHERE id = $1 AND user_id = $2
					 FOR UPDATE`,
					[imageId, userId]
				);
				const image = imageResult.rows[0];
				if (!image || image.delete_state === 'deleted') {
					throw new HistoryRepositoryError('NOT_FOUND', 'Image was not found');
				}
				if (image.delete_state !== 'active') {
					return { alreadyPending: true, pendingFiles: 1 };
				}
				const updated = await client.query(
					`UPDATE generated_images
					 SET delete_state = 'pending', next_cleanup_at = $3,
					     cleanup_lease_id = NULL, cleanup_lease_expires_at = NULL,
					     updated_at = $3
					 WHERE id = $1 AND user_id = $2 AND delete_state = 'active'`,
					[imageId, userId, now]
				);
				if (updated.rowCount !== 1) throw invariant('image changed while locked');
				await insertAudit(client, {
					action: 'image.delete',
					actorUserId,
					requestId: input.requestId,
					targetId: imageId,
					targetType: 'image'
				});
				return { alreadyPending: false, pendingFiles: 1 };
			});
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async recordAdminImageAccess(input: {
		actorUserId: string;
		imageId: string;
		reason: string;
		requestId: string;
	}): Promise<void> {
		const actorUserId = uuid(input.actorUserId, 'actorUserId');
		const imageId = uuid(input.imageId, 'imageId');
		const reason = input.reason.trim();
		if (reason.length < 1 || reason.length > 2_000 || !isSafeExternalText(reason)) {
			throw invalid('reason is invalid');
		}
		if (input.requestId.length < 1 || input.requestId.length > 255) throw invalid('requestId is invalid');
		try {
			await withTransaction(this.pool, async (client) => {
				const image = await client.query(
					"SELECT 1 FROM generated_images WHERE id = $1 AND delete_state = 'active' FOR SHARE",
					[imageId]
				);
				if (image.rowCount !== 1) throw new HistoryRepositoryError('NOT_FOUND', 'Image was not found');
				await insertAudit(client, {
					action: 'admin_image.access',
					actorUserId,
					reason,
					requestId: input.requestId,
					targetId: imageId,
					targetType: 'image'
				});
			});
		} catch (error) {
			throw normalizeError(error);
		}
	}
}
