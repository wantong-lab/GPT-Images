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
	repository: Pick<SubmissionRepository, 'findIdempotent' | 'submit'>;
	storage: Pick<FileStorage, 'delete' | 'putImage'>;
	tokens: Pick<TokenService, 'listModels'>;
}

export interface JobSubmissionIdentity {
	newApiUserId: number;
	userId: string;
}

export interface SubmitJobRequest {
	idempotencyKey: string;
	identity: JobSubmissionIdentity;
	request: Request;
	requestId: string;
}

export interface JobSubmissionResult {
	disposition: 'created' | 'replayed';
	job: SubmittedImageJob;
}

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
		case 'USER_DISABLED':
			return new AppError('USER_DISABLED', '当前账户已停用。', 403);
		case 'COMMIT_OUTCOME_UNKNOWN':
			return new AppError('SUBMISSION_OUTCOME_UNKNOWN', '任务提交状态暂时无法确认。', 503);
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
				fingerprint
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
