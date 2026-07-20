import { randomUUID } from 'node:crypto';

import { AppError } from '../errors';
import { containsSensitiveText } from '../security/sensitive-text';
import type { FileStorage, StorageFile, ValidatedImage } from '../storage';
import { StorageError } from '../storage';
import type { TokenService } from '../token/service';
import { createSubmissionFingerprint } from './fingerprint';
import {
	MAX_JOB_FILE_BYTES,
	parseJobMultipartRequest,
	type JobMultipartSink,
	type ParsedJobMultipartRequest
} from './multipart';
import {
	SubmissionRepositoryError,
	type RetrySourceLease,
	type SourceCopyPurpose,
	type SubmissionInputFile,
	type SubmissionRepository,
	type SubmittedImageJob
} from './submission-repository';
import {
	jobSubmissionRequestSchema,
	validateSubmissionAgainstCapabilities,
	type JobSubmissionRequest
} from './submission-schema';

export interface StoredSubmissionInput extends StorageFile, ValidatedImage {
	id: string;
}

export type SubmissionMultipartParser = (
	request: Request,
	sink: JobMultipartSink<StoredSubmissionInput>
) => Promise<ParsedJobMultipartRequest<StoredSubmissionInput>>;

export interface SubmissionLogger {
	warn(bindings: Record<string, unknown>, message: string): void;
}

export interface JobSubmissionServiceDependencies {
	enqueue(jobId: string): Promise<unknown>;
	logger: SubmissionLogger;
	parseMultipart?: SubmissionMultipartParser;
	repository: Pick<
		SubmissionRepository,
		| 'acquireRetrySourceLease'
		| 'findIdempotent'
		| 'findRetryIdempotent'
		| 'releaseRetrySourceLease'
		| 'renewRetrySourceLease'
		| 'submit'
	>;
	storage: Pick<FileStorage, 'delete' | 'openRead' | 'putImage'>;
	tokens: Pick<TokenService, 'listModels'>;
}

export interface JobSubmissionIdentity {
	newApiUserId: number;
	userId: string;
}

export interface SubmitJobRequest {
	conversationId?: string;
	idempotencyKey: string;
	identity: JobSubmissionIdentity;
	request: Request;
	requestId: string;
}

export interface JobSubmissionResult {
	disposition: 'created' | 'replayed';
	job: SubmittedImageJob;
}

export interface RetryJobRequest {
	idempotencyKey: string;
	identity: JobSubmissionIdentity;
	requestId: string;
	sourceJobId: string;
}

export type RegenerateJobRequest = RetryJobRequest;

const RETRY_SOURCE_LEASE_DURATION_MS = 120_000;
const RETRY_SOURCE_LEASE_RENEW_INTERVAL_MS = 40_000;

function invalidRequest(): AppError {
	return new AppError('INVALID_REQUEST', '请求参数无效。', 400);
}

function storageError(error: unknown): AppError {
	if (!(error instanceof StorageError)) {
		return new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
	}
	if (error.code === 'STORAGE_IMAGE_TOO_LARGE') {
		return new AppError('UPLOAD_TOO_LARGE', '上传文件超过大小限制。', 413, {
			max_bytes: MAX_JOB_FILE_BYTES
		});
	}
	if (
		error.code === 'STORAGE_INVALID_IMAGE' ||
		error.code === 'STORAGE_IMAGE_DIMENSIONS' ||
		error.code === 'STORAGE_ANIMATED_IMAGE'
	) {
		return new AppError('INVALID_IMAGE', '图片文件无效。', 400);
	}
	return new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
}

function repositoryError(error: SubmissionRepositoryError): AppError {
	switch (error.code) {
		case 'IDEMPOTENCY_CONFLICT':
			return new AppError('IDEMPOTENCY_CONFLICT', '该请求与已有任务冲突。', 409);
		case 'QUEUE_LIMIT_REACHED':
			return new AppError('QUEUE_LIMIT_REACHED', '排队任务已达到上限。', 429, error.details);
		case 'QUOTA_EXCEEDED':
			return new AppError('QUOTA_EXCEEDED', '存储空间不足。', 409, error.details);
		case 'OUTPUT_LIMIT_EXCEEDED':
			return new AppError('INVALID_PARAMETER_COMBINATION', '所选参数组合不受支持。', 422, {
				fields: ['n']
			});
		case 'SERVICE_PAUSED':
			return new AppError('SERVICE_PAUSED', '生成服务已暂停。', 503);
		case 'INTEGRATION_UNAVAILABLE':
			return new AppError('INTEGRATION_UNAVAILABLE', 'New API 集成暂时不可用。', 503);
		case 'USER_DISABLED':
			return new AppError('USER_DISABLED', '当前账户已停用。', 403);
		case 'COMMIT_OUTCOME_UNKNOWN':
			return new AppError('SUBMISSION_OUTCOME_UNKNOWN', '任务提交状态暂时无法确认。', 503);
		case 'RETRY_NOT_FOUND':
			return new AppError('RESOURCE_NOT_FOUND', '请求的资源不存在。', 404);
		case 'RETRY_INVALID_STATE':
			return new AppError('INVALID_JOB_STATE', '任务当前状态不允许此操作。', 409);
		case 'RETRY_COPY_BUSY':
			return new AppError(
				'QUEUE_LIMIT_REACHED',
				'已有任务正在复制输入，请稍后重试。',
				429,
				error.details
			);
		case 'RETRY_INPUTS_UNAVAILABLE':
			return new AppError('RETRY_INPUTS_UNAVAILABLE', '原任务输入已过期或不可用。', 409);
		case 'POLICY_CHANGED':
		case 'UNAVAILABLE':
			return new AppError('SUBMISSION_UNAVAILABLE', '任务提交服务暂时不可用。', 503);
	}
}

function normalizedRequest(value: Record<string, unknown>): JobSubmissionRequest {
	const parsed = jobSubmissionRequestSchema.safeParse(value);
	if (!parsed.success) throw invalidRequest();
	return parsed.data;
}

function normalizedSha256(value: string): Buffer {
	if (!/^[0-9a-f]{64}$/.test(value)) {
		throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
	}
	return Buffer.from(value, 'hex');
}

function submissionParams(request: JobSubmissionRequest): Readonly<Record<string, unknown>> {
	return {
		...(request.quality === undefined ? {} : { quality: request.quality }),
		...(request.size === undefined ? {} : { size: request.size }),
		...(request.output_format === undefined ? {} : { output_format: request.output_format }),
		...(request.output_compression === undefined
			? {}
			: { output_compression: request.output_compression }),
		...(request.background === undefined ? {} : { background: request.background }),
		...(request.moderation === undefined ? {} : { moderation: request.moderation }),
		...(request.input_fidelity === undefined ? {} : { input_fidelity: request.input_fidelity })
	};
}

function persistedOriginalName(
	file: ParsedJobMultipartRequest<StoredSubmissionInput>['images'][number]
): string {
	if (!containsSensitiveText(file.originalName)) return file.originalName;
	const basename = file.kind === 'mask' ? 'mask' : `reference-${file.position + 1}`;
	return `${basename}.${file.stored.extension}`;
}

export class JobSubmissionService {
	private readonly parseMultipart: SubmissionMultipartParser;

	constructor(private readonly dependencies: JobSubmissionServiceDependencies) {
		this.parseMultipart = dependencies.parseMultipart ?? parseJobMultipartRequest;
	}

	async submit(input: SubmitJobRequest): Promise<JobSubmissionResult> {
		const jobId = randomUUID();
		const conversationId = input.conversationId ?? null;
		const sink: JobMultipartSink<StoredSubmissionInput> = {
			remove: async (stored) => this.dependencies.storage.delete(stored.key),
			write: async (part) => {
				const id = randomUUID();
				try {
					const stored = await this.dependencies.storage.putImage({
						data: part.data,
						fileId: id,
						jobId,
						kind: part.kind,
						userId: input.identity.userId
					});
					return { ...stored, id };
				} catch (error) {
					if (error instanceof AppError) throw error;
					throw storageError(error);
				}
			}
		};

		const parsed = await this.parseMultipart(input.request, sink);
		let filesOwnedBySubmission = true;
		let cleaned = false;

		const cleanup = async (): Promise<void> => {
			if (cleaned || !filesOwnedBySubmission) return;
			cleaned = true;
			const files = [...parsed.images, ...(parsed.mask ? [parsed.mask] : [])];
			for (let index = files.length - 1; index >= 0; index -= 1) {
				try {
					await sink.remove(files[index]!.stored);
				} catch {
					this.dependencies.logger.warn(
						{
							event: 'job.input_cleanup_deferred',
							job_id: jobId,
							request_id: input.requestId
						},
						'Image job input cleanup deferred'
					);
				}
			}
		};

		try {
			const request = normalizedRequest(parsed.request);
			const fingerprint = createSubmissionFingerprint({
				images: parsed.images.map((file) => ({
					sha256: normalizedSha256(file.stored.sha256)
				})),
				mask: parsed.mask
					? { sha256: normalizedSha256(parsed.mask.stored.sha256) }
					: undefined,
				request
			});

			const existing = await this.dependencies.repository.findIdempotent(
				input.identity.userId,
				input.idempotencyKey,
				fingerprint,
				conversationId
			);
			if (existing.kind === 'conflict') {
				throw new AppError('IDEMPOTENCY_CONFLICT', '该请求与已有任务冲突。', 409);
			}
			if (existing.kind === 'match') {
				await cleanup();
				await this.enqueueIfQueued(existing.job, input.requestId);
				return { disposition: 'replayed', job: existing.job };
			}

			const models = await this.dependencies.tokens.listModels(
				input.identity.newApiUserId,
				request.token_id
			);
			const model = models.find((candidate) => candidate.id === request.model);
			if (!model) {
				throw new AppError('MODEL_NOT_ALLOWED', '所选密钥不能使用该模型。', 422);
			}

			const mode = validateSubmissionAgainstCapabilities(request, {
				capabilities: model.capabilities,
				hasMask: parsed.mask !== null,
				maxOutputsPerJob: 10,
				referenceImageCount: parsed.images.length
			});
			const inputFiles: SubmissionInputFile[] = [
				...parsed.images,
				...(parsed.mask ? [parsed.mask] : [])
			].map((file) => ({
				height: file.stored.height,
				id: file.stored.id,
				kind: file.kind,
				mimeType: file.stored.mimeType,
				originalName: persistedOriginalName(file),
				position: file.position,
				sha256: normalizedSha256(file.stored.sha256),
				sizeBytes: file.stored.sizeBytes,
				storageKey: file.stored.key,
				width: file.stored.width
			}));

			const submitted = await this.dependencies.repository.submit({
				conversationId,
				expectedModelCapabilities: model.capabilities,
				idempotencyKey: input.idempotencyKey,
				inputFiles,
				jobId,
				mode,
				model: request.model,
				params: submissionParams(request),
				prompt: request.prompt,
				requestFingerprint: fingerprint,
				requestedOutputs: request.n,
				retryOfJobId: null,
				tokenId: request.token_id,
				userId: input.identity.userId
			});

			if (submitted.kind === 'replay') await cleanup();
			else filesOwnedBySubmission = false;
			await this.enqueueIfQueued(submitted.job, input.requestId);
			return {
				disposition: submitted.kind === 'created' ? 'created' : 'replayed',
				job: submitted.job
			};
		} catch (error) {
			const retainFiles =
				error instanceof SubmissionRepositoryError && error.stagedFileDisposition === 'retain';
			if (!retainFiles) await cleanup();
			if (error instanceof AppError) throw error;
			if (error instanceof SubmissionRepositoryError) throw repositoryError(error);
			throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
		}
	}

	async retry(input: RetryJobRequest): Promise<JobSubmissionResult> {
		return this.copySource(input, 'retry');
	}

	async regenerate(input: RegenerateJobRequest): Promise<JobSubmissionResult> {
		return this.copySource(input, 'regenerate');
	}

	private async copySource(
		input: RetryJobRequest,
		purpose: SourceCopyPurpose
	): Promise<JobSubmissionResult> {
		const jobId = randomUUID();
		const copiedFiles: SubmissionInputFile[] = [];
		let sourceLease: RetrySourceLease | null = null;
		let leaseRenewal: Promise<void> | null = null;
		let leaseRenewalError: unknown;
		let leaseTimer: ReturnType<typeof setInterval> | null = null;
		let filesOwnedByRetry = true;
		let cleaned = false;

		const renewLease = async (): Promise<void> => {
			if (!sourceLease || leaseRenewalError) return;
			if (leaseRenewal) return leaseRenewal;
			const lease = sourceLease;
			const renewal = (async () => {
				try {
					const renewed = await this.dependencies.repository.renewRetrySourceLease({
						leaseDurationMs: RETRY_SOURCE_LEASE_DURATION_MS,
						leaseId: lease.leaseId,
						sourceCopyPurpose: purpose,
						sourceJobId: input.sourceJobId,
						userId: input.identity.userId
					});
					if (!renewed) {
						leaseRenewalError = new SubmissionRepositoryError(
							'RETRY_INPUTS_UNAVAILABLE',
							'Retry source lease expired'
						);
					}
				} catch (error) {
					leaseRenewalError = error;
				}
			})();
			leaseRenewal = renewal;
			try {
				await renewal;
			} finally {
				if (leaseRenewal === renewal) leaseRenewal = null;
			}
		};

		const assertLease = (): void => {
			if (leaseRenewalError) throw leaseRenewalError;
		};

		const releaseLease = async (): Promise<void> => {
			if (leaseTimer) {
				clearInterval(leaseTimer);
				leaseTimer = null;
			}
			if (leaseRenewal) await leaseRenewal;
			if (!sourceLease) return;
			const lease = sourceLease;
			sourceLease = null;
			try {
				await this.dependencies.repository.releaseRetrySourceLease({
					leaseId: lease.leaseId,
					sourceCopyPurpose: purpose,
					sourceJobId: input.sourceJobId,
					userId: input.identity.userId
				});
			} catch {
				this.dependencies.logger.warn(
					{
						event: 'job.retry_source_lease_release_deferred',
						job_id: jobId,
						request_id: input.requestId
					},
					'Retry source lease release deferred until expiry'
				);
			}
		};

		const cleanup = async (): Promise<void> => {
			if (cleaned || !filesOwnedByRetry) return;
			cleaned = true;
			for (let index = copiedFiles.length - 1; index >= 0; index -= 1) {
				try {
					await this.dependencies.storage.delete(copiedFiles[index]!.storageKey);
				} catch {
					this.dependencies.logger.warn(
						{
							event: 'job.retry_input_cleanup_deferred',
							job_id: jobId,
							request_id: input.requestId
						},
						'Retried image job input cleanup deferred'
					);
				}
			}
		};

		try {
			const existing = await this.dependencies.repository.findRetryIdempotent(
				input.identity.userId,
				input.idempotencyKey,
				input.sourceJobId,
				purpose
			);
			if (existing.kind === 'conflict') {
				throw new AppError('IDEMPOTENCY_CONFLICT', '该请求与已有任务冲突。', 409);
			}
			if (existing.kind === 'match') {
				await this.enqueueIfQueued(existing.job, input.requestId);
				return { disposition: 'replayed', job: existing.job };
			}

			const preflight = await this.dependencies.repository.acquireRetrySourceLease({
				idempotencyKey: input.idempotencyKey,
				leaseDurationMs: RETRY_SOURCE_LEASE_DURATION_MS,
				leaseId: randomUUID(),
				sourceCopyPurpose: purpose,
				sourceJobId: input.sourceJobId,
				userId: input.identity.userId
			});
			if (preflight.kind === 'replay') {
				await this.enqueueIfQueued(preflight.job, input.requestId);
				return { disposition: 'replayed', job: preflight.job };
			}
			sourceLease = preflight.lease;
			leaseTimer = setInterval(() => void renewLease(), RETRY_SOURCE_LEASE_RENEW_INTERVAL_MS);
			leaseTimer.unref();
			const source = sourceLease.source;
			const request = normalizedRequest({
				...source.params,
				model: source.model,
				n: source.requestedOutputs,
				prompt: source.prompt,
				token_id: source.tokenId
			});
			const models = await this.dependencies.tokens.listModels(
				input.identity.newApiUserId,
				request.token_id
			);
			const model = models.find((candidate) => candidate.id === request.model);
			if (!model) throw new AppError('MODEL_NOT_ALLOWED', '所选密钥不能使用该模型。', 422);
			const referenceCount = source.inputFiles.filter((file) => file.kind === 'reference').length;
			const mode = validateSubmissionAgainstCapabilities(request, {
				capabilities: model.capabilities,
				hasMask: source.inputFiles.some((file) => file.kind === 'mask'),
				maxOutputsPerJob: 10,
				referenceImageCount: referenceCount
			});
			if (mode !== source.mode) {
				throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
			}

			for (const file of source.inputFiles) {
				assertLease();
				const id = randomUUID();
				let stream;
				try {
					stream = await this.dependencies.storage.openRead(file.storageKey);
					const stored = await this.dependencies.storage.putImage({
						data: stream,
						fileId: id,
						jobId,
						kind: file.kind,
						userId: input.identity.userId
					});
					const copied: SubmissionInputFile = {
						height: stored.height,
						id,
						kind: file.kind,
						mimeType: stored.mimeType,
						originalName: containsSensitiveText(file.originalName)
							? file.kind === 'mask'
								? `mask.${stored.extension}`
								: `reference-${file.position + 1}.${stored.extension}`
							: file.originalName,
						position: file.position,
						sha256: normalizedSha256(stored.sha256),
						sizeBytes: stored.sizeBytes,
						storageKey: stored.key,
						width: stored.width
					};
					copiedFiles.push(copied);
					if (
						copied.sizeBytes !== file.sizeBytes ||
						copied.width !== file.width ||
						copied.height !== file.height ||
						copied.mimeType !== file.mimeType ||
						!Buffer.from(copied.sha256).equals(Buffer.from(file.sha256))
					) {
						throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
					}
					assertLease();
				} catch (error) {
					if (error instanceof AppError) throw error;
					if (error instanceof SubmissionRepositoryError) throw error;
					throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
				} finally {
					stream?.destroy();
				}
			}
			await renewLease();
			assertLease();

			const images = copiedFiles
				.filter((file) => file.kind === 'reference')
				.sort((left, right) => left.position - right.position);
			const mask = copiedFiles.find((file) => file.kind === 'mask');
			const fingerprint = createSubmissionFingerprint({
				images: images.map((file) => ({ sha256: Buffer.from(file.sha256) })),
				...(mask ? { mask: { sha256: Buffer.from(mask.sha256) } } : {}),
				request
			});
			if (!fingerprint.equals(Buffer.from(source.requestFingerprint))) {
				throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
			}

			const submitted = await this.dependencies.repository.submit({
				conversationId: source.conversationId,
				expectedModelCapabilities: model.capabilities,
				idempotencyKey: input.idempotencyKey,
				inputFiles: copiedFiles,
				jobId,
				mode,
				model: request.model,
				params: submissionParams(request),
				prompt: request.prompt,
				requestFingerprint: fingerprint,
				requestedOutputs: request.n,
				retryOfJobId: input.sourceJobId,
				sourceCopyPurpose: purpose,
				retrySourceFingerprint: source.requestFingerprint,
				retrySourceLeaseId: sourceLease.leaseId,
				tokenId: request.token_id,
				userId: input.identity.userId
			});
			if (submitted.kind === 'replay') await cleanup();
			else filesOwnedByRetry = false;
			await this.enqueueIfQueued(submitted.job, input.requestId);
			return {
				disposition: submitted.kind === 'created' ? 'created' : 'replayed',
				job: submitted.job
			};
		} catch (error) {
			const retainFiles =
				error instanceof SubmissionRepositoryError && error.stagedFileDisposition === 'retain';
			if (!retainFiles) await cleanup();
			if (error instanceof AppError) throw error;
			if (error instanceof SubmissionRepositoryError) throw repositoryError(error);
			throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
		} finally {
			await releaseLease();
		}
	}

	private async enqueueIfQueued(job: SubmittedImageJob, requestId: string): Promise<void> {
		if (job.status !== 'queued') return;
		try {
			await this.dependencies.enqueue(job.id);
		} catch {
			this.dependencies.logger.warn(
				{ event: 'job.enqueue_deferred', job_id: job.id, request_id: requestId },
				'Image job enqueue deferred to reconciliation'
			);
		}
	}
}
