import type { Pool, PoolClient } from 'pg';

const MAX_SAFE_BYTES = 9_007_199_254_740_991n;
const USER_JOB_LOCK_NAMESPACE = 'image-job-user:';

export type SubmissionMode = 'edit' | 'generation';
export type SubmissionJobStatus =
	| 'cancelled'
	| 'failed'
	| 'processing'
	| 'queued'
	| 'succeeded'
	| 'uncertain';

export interface SubmissionInputFile {
	height: number;
	id: string;
	kind: 'mask' | 'reference';
	mimeType: string;
	originalName: string;
	position: number;
	sha256: Uint8Array;
	sizeBytes: number;
	storageKey: string;
	width: number;
}

export interface SubmitImageJobInput {
	expectedModelCapabilities: Readonly<Record<string, unknown>>;
	idempotencyKey: string;
	inputFiles: SubmissionInputFile[];
	jobId: string;
	mode: SubmissionMode;
	model: string;
	params: Readonly<Record<string, unknown>>;
	prompt: string | null;
	requestFingerprint: Uint8Array;
	requestedOutputs: number;
	retryOfJobId: string | null;
	tokenId: number;
	userId: string;
}

export interface SubmittedImageJob {
	createdAt: Date;
	id: string;
	reservationBytes: number;
	status: SubmissionJobStatus;
}

export type SubmissionResult = Readonly<{
	job: SubmittedImageJob;
	kind: 'created' | 'replay';
}>;

export type IdempotencyLookupResult =
	| Readonly<{ kind: 'conflict' }>
	| Readonly<{ job: SubmittedImageJob; kind: 'match' }>
	| Readonly<{ kind: 'missing' }>;

export type SubmissionRepositoryErrorCode =
	| 'COMMIT_OUTCOME_UNKNOWN'
	| 'IDEMPOTENCY_CONFLICT'
	| 'OUTPUT_LIMIT_EXCEEDED'
	| 'POLICY_CHANGED'
	| 'QUEUE_LIMIT_REACHED'
	| 'QUOTA_EXCEEDED'
	| 'SERVICE_PAUSED'
	| 'UNAVAILABLE'
	| 'USER_DISABLED';

export type StagedFileDisposition = 'delete' | 'retain';

export class SubmissionRepositoryError extends Error {
	readonly code: SubmissionRepositoryErrorCode;
	readonly details: Readonly<Record<string, number | string>>;
	readonly stagedFileDisposition: StagedFileDisposition;

	constructor(
		code: SubmissionRepositoryErrorCode,
		message: string,
		options: {
			cause?: unknown;
			details?: Readonly<Record<string, number | string>>;
			stagedFileDisposition?: StagedFileDisposition;
		} = {}
	) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		this.name = 'SubmissionRepositoryError';
		this.code = code;
		this.details = Object.freeze({ ...(options.details ?? {}) });
		this.stagedFileDisposition = options.stagedFileDisposition ?? 'delete';
	}
}

interface IdempotencyRow {
	created_at: Date;
	id: string;
	request_fingerprint: Buffer;
	reservation_bytes: string;
	status: SubmissionJobStatus;
}

interface StorageAccountRow {
	reserved_bytes: string;
	result_bytes: string;
	temporary_bytes: string;
}

interface QuotaRow {
	mode: 'fixed' | 'inherit' | 'unlimited';
	quota_bytes: string | null;
}

interface SettingRow {
	key: string;
	value: unknown;
}

interface ModelRow {
	capabilities_match: boolean;
	enabled: boolean;
	reservation_bytes_per_output: string;
}

interface ActiveCountRow {
	processing_count: string;
	queued_count: string;
}

interface CreatedJobRow {
	created_at: Date;
	id: string;
	reservation_bytes: string;
	status: SubmissionJobStatus;
}

function repositoryError(
	code: SubmissionRepositoryErrorCode,
	message: string,
	options?: ConstructorParameters<typeof SubmissionRepositoryError>[2]
): SubmissionRepositoryError {
	return new SubmissionRepositoryError(code, message, options);
}

function policyChanged(message = 'Submission policy changed'): SubmissionRepositoryError {
	return repositoryError('POLICY_CHANGED', message);
}

function unavailable(cause?: unknown): SubmissionRepositoryError {
	return repositoryError('UNAVAILABLE', 'Submission repository is unavailable', { cause });
}

function commitOutcomeUnknown(commitError: unknown, ...resolutionErrors: unknown[]): SubmissionRepositoryError {
	const causes = [commitError, ...resolutionErrors];
	return repositoryError(
		'COMMIT_OUTCOME_UNKNOWN',
		'Submission commit outcome could not be resolved',
		{
			cause: causes.length === 1 ? causes[0] : new AggregateError(causes),
			stagedFileDisposition: 'retain'
		}
	);
}

function jsonValue(value: unknown, field: string): string {
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(value);
	} catch {
		throw policyChanged(`${field} is not serializable`);
	}
	if (serialized === undefined) throw policyChanged(`${field} is not serializable`);
	return serialized;
}

function safeInteger(value: unknown, field: string, minimum = 0): number {
	if (!Number.isSafeInteger(value) || (value as number) < minimum) {
		throw policyChanged(`${field} is outside the supported range`);
	}
	return value as number;
}

function safeDatabaseBigInt(value: string, field: string): bigint {
	if (!/^(?:0|[1-9]\d*)$/.test(value)) throw unavailable(new Error(`Invalid ${field}`));
	const parsed = BigInt(value);
	if (parsed > MAX_SAFE_BYTES) throw policyChanged(`${field} exceeds the supported range`);
	return parsed;
}

function safeDatabaseCount(value: string, field: string): number {
	const parsed = safeDatabaseBigInt(value, field);
	return Number(parsed);
}

function safeNumber(value: bigint, field: string): number {
	if (value < 0n || value > MAX_SAFE_BYTES) throw policyChanged(`${field} exceeds the supported range`);
	return Number(value);
}

function validatedDigest(value: Uint8Array, field: string): Buffer {
	if (!(value instanceof Uint8Array) || value.byteLength !== 32) {
		throw policyChanged(`${field} must be a 32-byte digest`);
	}
	return Buffer.from(value);
}

function mapJob(row: IdempotencyRow | CreatedJobRow): SubmittedImageJob {
	return {
		createdAt: row.created_at,
		id: row.id,
		reservationBytes: safeNumber(
			safeDatabaseBigInt(row.reservation_bytes, 'job reservation'),
			'job reservation'
		),
		status: row.status
	};
}

async function readIdempotency(
	database: Pool | PoolClient,
	userId: string,
	idempotencyKey: string,
	requestFingerprint: Buffer
): Promise<IdempotencyLookupResult> {
	const result = await database.query<IdempotencyRow>(
		`SELECT id, status, created_at, reservation_bytes::text, request_fingerprint
		 FROM image_jobs
		 WHERE user_id = $1 AND idempotency_key = $2`,
		[userId, idempotencyKey]
	);
	const row = result.rows[0];
	if (!row) return { kind: 'missing' };
	if (!Buffer.from(row.request_fingerprint).equals(requestFingerprint)) return { kind: 'conflict' };
	return { job: mapJob(row), kind: 'match' };
}

async function lockSubmissionUser(client: PoolClient, userId: string): Promise<void> {
	await client.query(
		`SELECT pg_advisory_xact_lock(
		   hashtextextended($2 || $1::uuid::text, 0)
		 )`,
		[userId, USER_JOB_LOCK_NAMESPACE]
	);
}

function settingInteger(
	settings: ReadonlyMap<string, unknown>,
	key: string,
	minimum: number
): number {
	if (!settings.has(key)) throw policyChanged(`Required setting ${key} is missing`);
	return safeInteger(settings.get(key), key, minimum);
}

function checkedInput(input: SubmitImageJobInput): {
	capabilitiesJson: string;
	fingerprint: Buffer;
	paramsJson: string;
	temporaryBytes: bigint;
} {
	if (!input || typeof input !== 'object') throw policyChanged('Submission input is invalid');
	if (input.mode !== 'generation' && input.mode !== 'edit') throw policyChanged('Submission mode is invalid');
	if (typeof input.prompt !== 'string' && input.prompt !== null) throw policyChanged('Prompt is invalid');
	if (typeof input.model !== 'string' || input.model.length < 1 || input.model.length > 255) {
		throw policyChanged('Model is invalid');
	}
	safeInteger(input.tokenId, 'token ID', 1);
	safeInteger(input.requestedOutputs, 'requested outputs', 1);
	if (!Array.isArray(input.inputFiles) || input.inputFiles.length > 11) {
		throw policyChanged('Input file collection is invalid');
	}

	let temporaryBytes = 0n;
	for (const [index, file] of input.inputFiles.entries()) {
		if (!file || typeof file !== 'object') throw policyChanged(`Input file ${index} is invalid`);
		temporaryBytes += BigInt(safeInteger(file.sizeBytes, `input file ${index} size`, 1));
		safeInteger(file.width, `input file ${index} width`, 1);
		safeInteger(file.height, `input file ${index} height`, 1);
		safeInteger(file.position, `input file ${index} position`, 0);
		validatedDigest(file.sha256, `input file ${index} SHA-256`);
	}
	if (temporaryBytes > MAX_SAFE_BYTES) throw policyChanged('Input bytes exceed the supported range');

	return {
		capabilitiesJson: jsonValue(input.expectedModelCapabilities, 'Expected model capabilities'),
		fingerprint: validatedDigest(input.requestFingerprint, 'Request fingerprint'),
		paramsJson: jsonValue(input.params, 'Submission parameters'),
		temporaryBytes
	};
}

function normalizeRepositoryError(error: unknown): SubmissionRepositoryError {
	return error instanceof SubmissionRepositoryError ? error : unavailable(error);
}

export class SubmissionRepository {
	constructor(private readonly pool: Pool) {}

	/**
	 * Read-only idempotency fast path. The authoritative submit transaction always
	 * repeats this lookup after taking the per-user advisory lock.
	 */
	async findIdempotent(
		userId: string,
		idempotencyKey: string,
		requestFingerprint: Uint8Array
	): Promise<IdempotencyLookupResult> {
		try {
			return await readIdempotency(
				this.pool,
				userId,
				idempotencyKey,
				validatedDigest(requestFingerprint, 'Request fingerprint')
			);
		} catch (error) {
			throw normalizeRepositoryError(error);
		}
	}

	async submit(input: SubmitImageJobInput): Promise<SubmissionResult> {
		const prepared = checkedInput(input);
		const client = await this.connect();
		let transactionOpen = false;
		let released = false;

		const release = (destroy = false): void => {
			if (released) return;
			released = true;
			client.release(destroy);
		};

		try {
			await client.query('BEGIN');
			transactionOpen = true;
			const intended = await this.submitLocked(client, input, prepared);

			try {
				await client.query('COMMIT');
				transactionOpen = false;
				release();
				return intended;
			} catch (commitError) {
				// A lost COMMIT response does not prove rollback. Never issue cleanup
				// based on that connection; resolve from a fresh pool checkout instead.
				transactionOpen = false;
				release(true);
				return await this.resolveUnknownCommit(input, prepared.fingerprint, intended, commitError);
			}
		} catch (error) {
			let rollbackFailed = false;
			let destroyClient = !transactionOpen;
			if (transactionOpen) {
				try {
					await client.query('ROLLBACK');
				} catch {
					rollbackFailed = true;
				}
			}
			if (rollbackFailed) destroyClient = true;
			release(destroyClient);
			throw normalizeRepositoryError(error);
		}
	}

	private async connect(): Promise<PoolClient> {
		try {
			return await this.pool.connect();
		} catch (error) {
			throw unavailable(error);
		}
	}

	private async submitLocked(
		client: PoolClient,
		input: SubmitImageJobInput,
		prepared: ReturnType<typeof checkedInput>
	): Promise<SubmissionResult> {
		await lockSubmissionUser(client, input.userId);

		const profile = await client.query(
			`SELECT id
			 FROM user_profiles
			 WHERE id = $1 AND status = 1
			 FOR SHARE`,
			[input.userId]
		);
		if (profile.rowCount !== 1) {
			throw repositoryError('USER_DISABLED', 'Submission user is unavailable');
		}

		const existing = await readIdempotency(
			client,
			input.userId,
			input.idempotencyKey,
			prepared.fingerprint
		);
		if (existing.kind === 'match') return { job: existing.job, kind: 'replay' };
		if (existing.kind === 'conflict') {
			throw repositoryError('IDEMPOTENCY_CONFLICT', 'Idempotency key belongs to another request');
		}

		await client.query(
			`INSERT INTO storage_accounts (user_id)
			 VALUES ($1)
			 ON CONFLICT (user_id) DO NOTHING`,
			[input.userId]
		);
		const accountResult = await client.query<StorageAccountRow>(
			`SELECT result_bytes::text, temporary_bytes::text, reserved_bytes::text
			 FROM storage_accounts
			 WHERE user_id = $1
			 FOR UPDATE`,
			[input.userId]
		);
		const account = accountResult.rows[0];
		if (!account) throw unavailable();

		const quotaResult = await client.query<QuotaRow>(
			`SELECT mode, quota_bytes::text
			 FROM user_storage_quotas
			 WHERE user_id = $1
			 FOR SHARE`,
			[input.userId]
		);

		const settingsResult = await client.query<SettingRow>(
			`SELECT key, value
			 FROM app_settings
			 WHERE key = ANY($1::text[])
			 ORDER BY key
			 FOR SHARE`,
			[[
				'default_quota_bytes',
				'generation_service_paused',
				'max_outputs_per_job',
				'per_user_queued_limit',
				'per_user_running_limit'
			]]
		);
		const settings = new Map(settingsResult.rows.map((row) => [row.key, row.value]));
		if (settings.size !== 5) throw policyChanged('Submission settings are incomplete');
		if (settings.get('generation_service_paused') !== false) {
			throw repositoryError('SERVICE_PAUSED', 'Generation service is paused');
		}
		const queuedLimit = settingInteger(settings, 'per_user_queued_limit', 0);
		settingInteger(settings, 'per_user_running_limit', 0);
		const maximumOutputs = settingInteger(settings, 'max_outputs_per_job', 1);
		if (input.requestedOutputs > maximumOutputs) {
			throw repositoryError('OUTPUT_LIMIT_EXCEEDED', 'Requested outputs exceed the current limit', {
				details: { limit: maximumOutputs }
			});
		}

		const modelResult = await client.query<ModelRow>(
			`SELECT enabled,
			        capabilities = $2::jsonb AS capabilities_match,
			        reservation_bytes_per_output::text
			 FROM model_capabilities
			 WHERE model_id = $1
			 FOR SHARE`,
			[input.model, prepared.capabilitiesJson]
		);
		const model = modelResult.rows[0];
		if (!model || !model.enabled || !model.capabilities_match) {
			throw policyChanged('Model policy changed during submission');
		}
		const reservationPerOutput = safeDatabaseBigInt(
			model.reservation_bytes_per_output,
			'model reservation'
		);
		const reservationBytes = reservationPerOutput * BigInt(input.requestedOutputs);
		if (reservationBytes > MAX_SAFE_BYTES) {
			throw policyChanged('Job reservation exceeds the supported range');
		}

		const activeResult = await client.query<ActiveCountRow>(
			`SELECT count(*) FILTER (WHERE status = 'queued')::text AS queued_count,
			        count(*) FILTER (WHERE status = 'processing')::text AS processing_count
			 FROM image_jobs
			 WHERE user_id = $1 AND status IN ('queued', 'processing')`,
			[input.userId]
		);
		const active = activeResult.rows[0];
		if (!active) throw unavailable();
		const queuedCount = safeDatabaseCount(active.queued_count, 'queued job count');
		// Running capacity is enforced by the worker claim transaction. Reading it
		// here observes corruption without preventing the documented 1 running + 3 queued state.
		safeDatabaseCount(active.processing_count, 'processing job count');
		if (queuedCount >= queuedLimit) {
			throw repositoryError('QUEUE_LIMIT_REACHED', 'Queued job limit reached', {
				details: { limit: queuedLimit, scope: 'queued' }
			});
		}

		const resultBytes = safeDatabaseBigInt(account.result_bytes, 'result bytes');
		const temporaryBytes = safeDatabaseBigInt(account.temporary_bytes, 'temporary bytes');
		const reservedBytes = safeDatabaseBigInt(account.reserved_bytes, 'reserved bytes');
		const currentBytes = resultBytes + temporaryBytes + reservedBytes;
		const requiredBytes = prepared.temporaryBytes + reservationBytes;
		if (currentBytes + requiredBytes > MAX_SAFE_BYTES) {
			throw policyChanged('Storage account exceeds the supported range');
		}

		const quota = quotaResult.rows[0];
		if (quota?.mode !== 'unlimited') {
			const effectiveQuota = quota?.mode === 'fixed'
				? quota.quota_bytes === null
					? (() => { throw policyChanged('Fixed quota is missing'); })()
					: safeDatabaseBigInt(quota.quota_bytes, 'fixed quota')
				: BigInt(settingInteger(settings, 'default_quota_bytes', 0));
			if (currentBytes >= effectiveQuota || currentBytes + requiredBytes > effectiveQuota) {
				throw repositoryError('QUOTA_EXCEEDED', 'Storage quota exceeded', {
					details: {
						quota_bytes: safeNumber(effectiveQuota, 'effective quota'),
						required_bytes: safeNumber(requiredBytes, 'required bytes'),
						reserved_bytes: safeNumber(reservedBytes, 'reserved bytes'),
						temporary_bytes: safeNumber(temporaryBytes, 'temporary bytes'),
						used_bytes: safeNumber(resultBytes, 'result bytes')
					}
				});
			}
		}

		const insertResult = await client.query<CreatedJobRow>(
			`INSERT INTO image_jobs
			 (id, user_id, token_id, mode, status, prompt, model, params,
			  requested_outputs, reservation_bytes, idempotency_key,
			  request_fingerprint, retry_of_job_id)
			 VALUES ($1, $2, $3, $4, 'queued', $5, $6, $7::jsonb,
			         $8, $9, $10, $11, $12)
			 ON CONFLICT (user_id, idempotency_key) DO NOTHING
			 RETURNING id, status, created_at, reservation_bytes::text`,
			[
				input.jobId,
				input.userId,
				input.tokenId,
				input.mode,
				input.prompt,
				input.model,
				prepared.paramsJson,
				input.requestedOutputs,
				reservationBytes.toString(),
				input.idempotencyKey,
				prepared.fingerprint,
				input.retryOfJobId
			]
		);
		const inserted = insertResult.rows[0];
		if (!inserted) {
			const raced = await readIdempotency(
				client,
				input.userId,
				input.idempotencyKey,
				prepared.fingerprint
			);
			if (raced.kind === 'match') return { job: raced.job, kind: 'replay' };
			if (raced.kind === 'conflict') {
				throw repositoryError('IDEMPOTENCY_CONFLICT', 'Idempotency key belongs to another request');
			}
			throw unavailable();
		}

		for (const file of input.inputFiles) {
			await client.query(
				`INSERT INTO job_input_files
				 (id, job_id, user_id, kind, position, storage_key, original_name,
				  mime_type, size_bytes, width, height, sha256)
				 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
				[
					file.id,
					input.jobId,
					input.userId,
					file.kind,
					file.position,
					file.storageKey,
					file.originalName,
					file.mimeType,
					file.sizeBytes,
					file.width,
					file.height,
					validatedDigest(file.sha256, 'Input file SHA-256')
				]
			);
		}

		const accountUpdate = await client.query(
			`UPDATE storage_accounts
			 SET temporary_bytes = temporary_bytes + $2::bigint,
			     reserved_bytes = reserved_bytes + $3::bigint,
			     over_quota = false
			 WHERE user_id = $1`,
			[input.userId, prepared.temporaryBytes.toString(), reservationBytes.toString()]
		);
		if (accountUpdate.rowCount !== 1) throw unavailable();

		return { job: mapJob(inserted), kind: 'created' };
	}

	private async resolveUnknownCommit(
		input: SubmitImageJobInput,
		fingerprint: Buffer,
		intended: SubmissionResult,
		commitError: unknown
	): Promise<SubmissionResult> {
		let client: PoolClient;
		try {
			client = await this.pool.connect();
		} catch (connectionError) {
			throw commitOutcomeUnknown(commitError, connectionError);
		}

		let transactionOpen = false;
		let released = false;
		const release = (destroy = false): void => {
			if (released) return;
			released = true;
			client.release(destroy);
		};
		let resolved: IdempotencyLookupResult;
		try {
			await client.query('BEGIN');
			transactionOpen = true;
			// The original submission holds this transaction-scoped lock until its
			// commit or rollback has become globally visible. The following SELECT is
			// a separate READ COMMITTED statement and therefore sees that final state.
			await lockSubmissionUser(client, input.userId);
			resolved = await readIdempotency(
				client,
				input.userId,
				input.idempotencyKey,
				fingerprint
			);
			await client.query('COMMIT');
			transactionOpen = false;
			release();
		} catch (resolutionError) {
			let rollbackError: unknown;
			if (transactionOpen) {
				try {
					await client.query('ROLLBACK');
					transactionOpen = false;
				} catch (error) {
					rollbackError = error;
				}
			}
			release(transactionOpen || rollbackError !== undefined);
			throw rollbackError === undefined
				? commitOutcomeUnknown(commitError, resolutionError)
				: commitOutcomeUnknown(commitError, resolutionError, rollbackError);
		}

		if (resolved.kind === 'conflict') {
			throw repositoryError('IDEMPOTENCY_CONFLICT', 'Idempotency key belongs to another request', {
				cause: commitError
			});
		}
		if (resolved.kind === 'missing') throw commitOutcomeUnknown(commitError);
		return {
			job: resolved.job,
			kind: intended.kind === 'created' && resolved.job.id === input.jobId ? 'created' : 'replay'
		};
	}
}
