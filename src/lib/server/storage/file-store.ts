import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, link, readdir, rm, rmdir, lstat, realpath, unlink } from 'node:fs/promises';
import { Readable } from 'node:stream';
import path from 'node:path';
import { syncDirectory } from './durability';
import { StorageError } from './errors';
import {
	buildStorageKey,
	validateExtension,
	validateStorageKey,
	validateUuid,
	type StorageExtension
} from './keys';
import {
	MAX_OUTPUT_IMAGE_BYTES,
	maximumImageBytes,
	validateImageBuffer,
	type ImageInputKind,
	type ValidatedImage
} from './image-validation';

type BinarySource = Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>;

export interface FileStoreOptions {
	/** Absolute or relative root. It is resolved once during construction. */
	root: string;
}

export interface PutFileOptions {
	userId: string;
	jobId: string;
	fileId: string;
	extension: StorageExtension | string;
	data: BinarySource;
	maximumBytes?: number;
}

export interface StorageFile {
	readonly key: string;
	readonly sizeBytes: number;
	readonly sha256: string;
}

export interface StorageStat {
	readonly key: string;
	readonly sizeBytes: number;
	readonly mtimeMs: number;
}

export interface StorageTemporaryObject {
	readonly relativePath: string;
	readonly mtimeMs: number;
	readonly sizeBytes: number;
}

export interface StorageEmptyDirectory {
	readonly relativePath: string;
	readonly mtimeMs: number;
}

export interface StorageObjectPage {
	readonly emptyDirectories: readonly StorageEmptyDirectory[];
	readonly nextAfter: string | null;
	readonly objects: readonly StorageStat[];
	readonly temporaryObjects: readonly StorageTemporaryObject[];
}

const locks = new Map<string, Promise<void>>();
export const MAX_STORED_FILE_BYTES = MAX_OUTPUT_IMAGE_BYTES;
const TEMPORARY_FILE_NAME_PATTERN = /^\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:png|jpe?g|webp)\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;
const TEMPORARY_STORAGE_KEY_PATTERN = /^users\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:png|jpe?g|webp)\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;
const STORAGE_USER_DIRECTORY_PATTERN = /^users\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STORAGE_JOB_DIRECTORY_PATTERN = /^users\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function validateTemporaryStorageKey(value: string): string {
	if (
		typeof value !== 'string' ||
		value.includes('\\') ||
		path.posix.isAbsolute(value) ||
		path.win32.isAbsolute(value) ||
		!TEMPORARY_STORAGE_KEY_PATTERN.test(value)
	) {
		throw new StorageError('STORAGE_INVALID_KEY', 'Invalid temporary storage object.');
	}
	return value;
}

function validateStorageDirectory(value: string): string {
	if (
		typeof value !== 'string' ||
		value.includes('\\') ||
		path.posix.isAbsolute(value) ||
		path.win32.isAbsolute(value) ||
		(!STORAGE_USER_DIRECTORY_PATTERN.test(value) && !STORAGE_JOB_DIRECTORY_PATTERN.test(value))
	) {
		throw new StorageError('STORAGE_INVALID_KEY', 'Invalid storage directory.');
	}
	return value;
}

function validateListingCursor(value: string): string {
	try {
		return validateStorageKey(value);
	} catch {
		try {
			return validateTemporaryStorageKey(value);
		} catch {
			return validateStorageDirectory(value);
		}
	}
}

function compareNames(left: { name: string }, right: { name: string }): number {
	return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

/** Serialize finalization for one key so a concurrent write never replaces it. */
async function withKeyLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
	const previous = locks.get(key) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>((resolve) => {
		release = resolve;
	});
	const chain = previous.then(() => current);
	locks.set(key, chain);
	await previous;
	try {
		return await operation();
	} finally {
		release();
		if (locks.get(key) === chain) locks.delete(key);
	}
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function isExists(error: unknown): boolean {
	return error instanceof Error && 'code' in error && error.code === 'EEXIST';
}

function isNotEmpty(error: unknown): boolean {
	return (
		error instanceof Error &&
		'code' in error &&
		(error.code === 'ENOTEMPTY' || error.code === 'EEXIST')
	);
}

function isPermission(error: unknown): boolean {
	return error instanceof Error && 'code' in error && (error.code === 'EACCES' || error.code === 'EPERM');
}

function isSymlinkError(error: unknown): boolean {
	return error instanceof Error && 'code' in error && error.code === 'ELOOP';
}

function asBytes(chunk: unknown): Uint8Array {
	if (chunk instanceof Uint8Array) return chunk;
	if (ArrayBuffer.isView(chunk)) {
		return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
	}
	if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
	throw new StorageError('STORAGE_IO_ERROR', 'Storage input must yield binary data.');
}

async function* iterateChunks(source: BinarySource): AsyncGenerator<Uint8Array> {
	if (source instanceof Uint8Array) {
		yield source;
		return;
	}
	for await (const chunk of source) yield asBytes(chunk);
}

async function collectChunks(source: BinarySource, maximumBytes: number): Promise<Uint8Array> {
	if (source instanceof Uint8Array) {
		if (source.byteLength > maximumBytes) {
			throw new StorageError('STORAGE_IMAGE_TOO_LARGE', 'Image file exceeds the size limit.');
		}
		return source;
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	for await (const chunk of iterateChunks(source)) {
		total += chunk.byteLength;
		if (total > maximumBytes) throw new StorageError('STORAGE_IMAGE_TOO_LARGE', 'Image file exceeds the size limit.');
		if (chunk.byteLength > 0) chunks.push(chunk);
	}
	const result = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		result.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return result;
}

export class FileStorage {
	readonly root: string;
	private rootRealPathPromise: Promise<string> | undefined;

	constructor(options: FileStoreOptions) {
		if (!options || typeof options.root !== 'string' || options.root.trim().length === 0) {
			throw new StorageError('STORAGE_PATH_ESCAPE', 'Storage root is invalid.');
		}
		this.root = path.resolve(options.root);
	}

	private getRootRealPath(): Promise<string> {
		if (!this.rootRealPathPromise) {
			const pending = this.ensureRoot().catch((error: unknown) => {
				if (this.rootRealPathPromise === pending) this.rootRealPathPromise = undefined;
				throw error;
			});
			this.rootRealPathPromise = pending;
		}
		return this.rootRealPathPromise;
	}

	/** Require a pre-provisioned private root so a missing Docker volume fails closed. */
	private async ensureRoot(): Promise<string> {
		try {
			const rootInfo = await lstat(this.root);
			if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
				throw new StorageError('STORAGE_SYMLINK', 'Storage root is not a directory.');
			}
			if ((rootInfo.mode & 0o077) !== 0) {
				throw new StorageError('STORAGE_IO_ERROR', 'Storage root permissions are not private.');
			}
			return await realpath(this.root);
		} catch (error) {
			if (error instanceof StorageError) throw error;
			throw new StorageError('STORAGE_IO_ERROR', 'Storage root is unavailable.', error as Error);
		}
	}

	private async resolveKey(key: string, requireExisting = false): Promise<{ key: string; filePath: string; parent: string; root: string }> {
		const validatedKey = validateStorageKey(key);
		const root = await this.getRootRealPath();
		const filePath = path.resolve(root, ...validatedKey.split('/'));
		const relative = path.relative(root, filePath);
		if (relative === '' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
			throw new StorageError('STORAGE_PATH_ESCAPE', 'Storage key escapes its root.');
		}

		const parent = path.dirname(filePath);
		const segments = path.relative(root, parent).split(path.sep).filter(Boolean);
		let current = root;
		for (const segment of segments) {
			current = path.join(current, segment);
			try {
				const info = await lstat(current);
				if (info.isSymbolicLink()) {
					throw new StorageError('STORAGE_SYMLINK', 'Storage path contains a symbolic link.');
				}
				if (!info.isDirectory()) {
					throw new StorageError('STORAGE_NOT_REGULAR_FILE', 'Storage parent is not a directory.');
				}
			} catch (error) {
				if (error instanceof StorageError) throw error;
				if (!isMissing(error)) {
					throw new StorageError('STORAGE_IO_ERROR', 'Storage path is unavailable.', error as Error);
				}
				if (requireExisting) throw new StorageError('STORAGE_NOT_FOUND', 'Storage object was not found.');
				break;
			}
		}

		if (requireExisting) {
			const parentReal = await realpath(parent);
			const parentRelative = path.relative(root, parentReal);
			if (parentRelative.startsWith(`..${path.sep}`) || path.isAbsolute(parentRelative)) {
				throw new StorageError('STORAGE_PATH_ESCAPE', 'Storage key escapes its root.');
			}
		}

		return { key: validatedKey, filePath, parent, root };
	}

	private async ensureParent(parent: string, root: string): Promise<void> {
		const segments = path.relative(root, parent).split(path.sep).filter(Boolean);
		let current = root;
		for (const segment of segments) {
			const next = path.join(current, segment);
			try {
				const info = await lstat(next);
				if (info.isSymbolicLink() || !info.isDirectory()) {
					throw new StorageError('STORAGE_SYMLINK', 'Storage path contains a symbolic link.');
				}
			} catch (error) {
				if (error instanceof StorageError) throw error;
				if (!isMissing(error)) throw new StorageError('STORAGE_IO_ERROR', 'Storage path is unavailable.', error as Error);
				try {
					await mkdir(next, { mode: 0o700 });
				} catch (mkdirError) {
					if (!isExists(mkdirError)) {
						throw new StorageError('STORAGE_IO_ERROR', 'Storage path is unavailable.', mkdirError as Error);
					}
				}
				const created = await lstat(next);
				if (created.isSymbolicLink() || !created.isDirectory()) {
					throw new StorageError('STORAGE_SYMLINK', 'Storage path contains a symbolic link.');
				}
			}
			current = next;
		}
		const parentReal = await realpath(parent);
		const relative = path.relative(root, parentReal);
		if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
			throw new StorageError('STORAGE_PATH_ESCAPE', 'Storage path escapes its root.');
		}
	}

	private async pruneEmptyParents(key: string): Promise<void> {
		const parts = key.split('/');
		if (parts.length !== 4) return;
		try {
			await this.deleteEmptyDirectory(parts.slice(0, 3).join('/'));
		} catch {
			// Orphan maintenance retries old empty directories and emits a static warning.
		}
	}

	private async fsyncFile(handle: Awaited<ReturnType<typeof open>>): Promise<void> {
		try {
			await handle.sync();
		} catch (error) {
			throw new StorageError('STORAGE_IO_ERROR', 'Storage file could not be synchronized.', error as Error);
		}
	}

	async put(options: PutFileOptions): Promise<StorageFile> {
		const maximumBytes = Math.min(options.maximumBytes ?? MAX_STORED_FILE_BYTES, MAX_STORED_FILE_BYTES);
		if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1) {
			throw new StorageError('STORAGE_IO_ERROR', 'Storage size limit is invalid.');
		}
		const key = buildStorageKey({
			userId: validateUuid(options.userId, 'userId'),
			jobId: validateUuid(options.jobId, 'jobId'),
			fileId: validateUuid(options.fileId, 'fileId'),
			extension: validateExtension(options.extension)
		});
		return withKeyLock(key, async () => {
			const target = await this.resolveKey(key);
			await this.ensureParent(target.parent, target.root);
			try {
				const existing = await lstat(target.filePath);
				if (existing) throw new StorageError('STORAGE_KEY_EXISTS', 'Storage key already exists.');
			} catch (error) {
				if (!isMissing(error)) {
					if (error instanceof StorageError) throw error;
					if (isPermission(error)) throw new StorageError('STORAGE_IO_ERROR', 'Storage object is inaccessible.', error as Error);
					throw new StorageError('STORAGE_IO_ERROR', 'Storage object could not be inspected.', error as Error);
				}
			}

			const temporaryPath = path.join(target.parent, `.${path.basename(target.filePath)}.${randomUUID()}.tmp`);
			let handle: Awaited<ReturnType<typeof open>> | undefined;
			let finalObjectInstalled = false;
			let sizeBytes = 0;
			const hash = createHash('sha256');
			try {
				handle = await open(temporaryPath, 'wx', 0o600);
				for await (const bytes of iterateChunks(options.data)) {
					if (bytes.byteLength === 0) continue;
					if (sizeBytes + bytes.byteLength > maximumBytes) {
						throw new StorageError('STORAGE_IMAGE_TOO_LARGE', 'Stored file exceeds the size limit.');
					}
					let offset = 0;
					while (offset < bytes.byteLength) {
						const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset);
						if (bytesWritten <= 0) throw new StorageError('STORAGE_IO_ERROR', 'Storage write made no progress.');
						offset += bytesWritten;
					}
					hash.update(bytes);
					sizeBytes += bytes.byteLength;
				}
				await this.fsyncFile(handle);
				await handle.close();
				handle = undefined;

				// A hard-link install is atomic and, unlike rename, cannot replace an
				// object that another process installed for the same key. The temporary
				// file is in the same directory, so this is a durable atomic commit.
				try {
					await link(temporaryPath, target.filePath);
					finalObjectInstalled = true;
				} catch (error) {
					if (isExists(error)) throw new StorageError('STORAGE_KEY_EXISTS', 'Storage key already exists.', error as Error);
					throw new StorageError('STORAGE_IO_ERROR', 'Storage object could not be committed.', error as Error);
				}
				try {
					await unlink(temporaryPath);
				} catch {
					// The committed object is valid even if cleanup of the temporary
					// hard-link is interrupted; orphan cleanup can remove it later.
				}
				await syncDirectory(target.parent);
				return { key, sizeBytes, sha256: hash.digest('hex') };
			} catch (error) {
				if (handle) {
					try {
						await handle.close();
					} catch {
						// Preserve the original storage error.
					}
				}
				if (finalObjectInstalled) {
					try {
						await unlink(target.filePath);
					} catch (cleanupError) {
						if (!isMissing(cleanupError)) {
							// A later orphan sweep must reconcile an installed object that
							// could not be removed after a failed durability barrier.
						}
					}
				}
				try {
					await rm(temporaryPath, { force: true });
				} catch {
					// A later orphan cleanup job can remove an unreferenced temp file.
				}
				if (finalObjectInstalled) {
					try {
						await syncDirectory(target.parent);
					} catch {
						// Preserve the original storage error.
					}
				}
				await this.pruneEmptyParents(key);
				if (error instanceof StorageError) throw error;
				throw new StorageError('STORAGE_IO_ERROR', 'Storage write failed.', error as Error);
			}
		});
	}

	/** Validate and persist an untrusted reference, mask, or output image. */
	async putImage(
		options: Omit<PutFileOptions, 'extension' | 'data'> & {
			kind?: ImageInputKind;
			data: BinarySource;
		}
	): Promise<StorageFile & ValidatedImage> {
		const kind = options.kind ?? 'reference';
		const maximumBytes = maximumImageBytes(kind);
		const data = await collectChunks(options.data, maximumBytes);
		const validation = await validateImageBuffer(data, kind);
		const stored = await this.put({
			userId: options.userId,
			jobId: options.jobId,
			fileId: options.fileId,
			extension: validation.extension,
			data,
			maximumBytes
		});
		return { ...stored, ...validation };
	}

	async openRead(key: string): Promise<Readable> {
		const target = await this.resolveKey(key, true);
		let info;
		try {
			info = await lstat(target.filePath);
		} catch (error) {
			if (isMissing(error)) throw new StorageError('STORAGE_NOT_FOUND', 'Storage object was not found.');
			throw new StorageError('STORAGE_IO_ERROR', 'Storage object could not be inspected.', error as Error);
		}
		if (info.isSymbolicLink()) throw new StorageError('STORAGE_SYMLINK', 'Storage object is a symbolic link.');
		if (!info.isFile()) throw new StorageError('STORAGE_NOT_REGULAR_FILE', 'Storage object is not a regular file.');

		let handle: Awaited<ReturnType<typeof open>> | undefined;
		try {
			const noFollow = constants.O_NOFOLLOW ?? 0;
			handle = await open(target.filePath, constants.O_RDONLY | noFollow);
			const finalInfo = await handle.stat();
			if (!finalInfo.isFile()) {
				await handle.close();
				throw new StorageError('STORAGE_NOT_REGULAR_FILE', 'Storage object is not a regular file.');
			}
			return handle.createReadStream({ autoClose: true });
		} catch (error) {
			try {
				if (handle) await handle.close();
			} catch {
				// Preserve the original open/stat error.
			}
			if (error instanceof StorageError) throw error;
			if (isMissing(error)) throw new StorageError('STORAGE_NOT_FOUND', 'Storage object was not found.');
			if (isPermission(error) || isSymlinkError(error)) {
				throw new StorageError('STORAGE_SYMLINK', 'Storage object could not be opened safely.');
			}
			throw new StorageError('STORAGE_IO_ERROR', 'Storage object could not be opened.', error as Error);
		}
	}

	async stat(key: string): Promise<StorageStat> {
		const target = await this.resolveKey(key, true);
		try {
			const info = await lstat(target.filePath);
			if (info.isSymbolicLink()) throw new StorageError('STORAGE_SYMLINK', 'Storage object is a symbolic link.');
			if (!info.isFile()) throw new StorageError('STORAGE_NOT_REGULAR_FILE', 'Storage object is not a regular file.');
			return { key: target.key, sizeBytes: info.size, mtimeMs: info.mtimeMs };
		} catch (error) {
			if (error instanceof StorageError) throw error;
			if (isMissing(error)) throw new StorageError('STORAGE_NOT_FOUND', 'Storage object was not found.');
			throw new StorageError('STORAGE_IO_ERROR', 'Storage object could not be inspected.', error as Error);
		}
	}

	/**
	 * Enumerate canonical stored objects without returning host paths. Directory
	 * names are sorted at every level so callers can resume with `after`.
	 */
	async listObjects(options: { after?: string; limit?: number } = {}): Promise<StorageObjectPage> {
		const limit = options.limit ?? 1_000;
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
			throw new StorageError('STORAGE_IO_ERROR', 'Storage listing limit is invalid.');
		}
		const after = options.after === undefined ? undefined : validateListingCursor(options.after);
		const afterParts = after?.split('/');
		const afterUser = afterParts?.[1];
		const afterJob = afterParts?.[2];
		const afterFile = afterParts?.[3];
		const root = await this.getRootRealPath();
		const usersRoot = path.join(root, 'users');
		let userEntries;
		try {
			userEntries = await readdir(usersRoot, { withFileTypes: true });
		} catch (error) {
			if (isMissing(error)) {
				return { emptyDirectories: [], nextAfter: null, objects: [], temporaryObjects: [] };
			}
			throw new StorageError('STORAGE_IO_ERROR', 'Storage objects could not be listed.', error as Error);
		}

		const objects: StorageStat[] = [];
		const temporaryObjects: StorageTemporaryObject[] = [];
		const emptyDirectories: StorageEmptyDirectory[] = [];
		let hasMore = false;
		let lastCandidate: string | null = null;
		const listedCount = (): number => objects.length + temporaryObjects.length + emptyDirectories.length;
		scan: for (const userEntry of userEntries.sort(compareNames)) {
			if (afterUser !== undefined && userEntry.name < afterUser) continue;
			if (userEntry.isSymbolicLink()) {
				throw new StorageError('STORAGE_SYMLINK', 'Storage tree contains a symbolic link.');
			}
			if (!userEntry.isDirectory()) continue;
			const userDirectory = path.join(usersRoot, userEntry.name);
			let jobEntries;
			try {
				jobEntries = await readdir(userDirectory, { withFileTypes: true });
			} catch (error) {
				if (isMissing(error)) continue;
				throw new StorageError('STORAGE_IO_ERROR', 'Storage objects could not be listed.', error as Error);
			}
			if (jobEntries.length === 0) {
				const candidate = `users/${userEntry.name}`;
				try {
					validateStorageDirectory(candidate);
				} catch {
					continue;
				}
				if (after !== undefined && candidate <= after) continue;
				if (listedCount() >= limit) {
					hasMore = true;
					break scan;
				}
				try {
					const info = await lstat(userDirectory);
					if (info.isSymbolicLink()) {
						throw new StorageError('STORAGE_SYMLINK', 'Storage tree contains a symbolic link.');
					}
					if (info.isDirectory()) {
						emptyDirectories.push({ mtimeMs: info.mtimeMs, relativePath: candidate });
						lastCandidate = candidate;
					}
				} catch (error) {
					if (error instanceof StorageError) throw error;
					if (!isMissing(error)) {
						throw new StorageError('STORAGE_IO_ERROR', 'Storage object could not be inspected.', error as Error);
					}
				}
				continue;
			}
			for (const jobEntry of jobEntries.sort(compareNames)) {
				if (
					afterUser !== undefined &&
					afterJob !== undefined &&
					userEntry.name === afterUser &&
					jobEntry.name < afterJob
				) {
					continue;
				}
				if (jobEntry.isSymbolicLink()) {
					throw new StorageError('STORAGE_SYMLINK', 'Storage tree contains a symbolic link.');
				}
				if (!jobEntry.isDirectory()) continue;
				const jobDirectory = path.join(userDirectory, jobEntry.name);
				let fileEntries;
				try {
					fileEntries = await readdir(jobDirectory, { withFileTypes: true });
				} catch (error) {
					if (isMissing(error)) continue;
					throw new StorageError('STORAGE_IO_ERROR', 'Storage objects could not be listed.', error as Error);
				}
				if (fileEntries.length === 0) {
					const candidate = `users/${userEntry.name}/${jobEntry.name}`;
					try {
						validateStorageDirectory(candidate);
					} catch {
						continue;
					}
					if (after !== undefined && candidate <= after) continue;
					if (listedCount() >= limit) {
						hasMore = true;
						break scan;
					}
					try {
						const info = await lstat(jobDirectory);
						if (info.isSymbolicLink()) {
							throw new StorageError('STORAGE_SYMLINK', 'Storage tree contains a symbolic link.');
						}
						if (info.isDirectory()) {
							emptyDirectories.push({ mtimeMs: info.mtimeMs, relativePath: candidate });
							lastCandidate = candidate;
						}
					} catch (error) {
						if (error instanceof StorageError) throw error;
						if (!isMissing(error)) {
							throw new StorageError(
								'STORAGE_IO_ERROR',
								'Storage object could not be inspected.',
								error as Error
							);
						}
					}
					continue;
				}
				for (const fileEntry of fileEntries.sort(compareNames)) {
					if (
						afterUser !== undefined &&
						afterJob !== undefined &&
						afterFile !== undefined &&
						userEntry.name === afterUser &&
						jobEntry.name === afterJob &&
						fileEntry.name <= afterFile
					) {
						continue;
					}
					if (fileEntry.isSymbolicLink()) {
						throw new StorageError('STORAGE_SYMLINK', 'Storage tree contains a symbolic link.');
					}
					if (!fileEntry.isFile()) continue;
					const candidate = `users/${userEntry.name}/${jobEntry.name}/${fileEntry.name}`;
					let key: string | undefined;
					let temporary = false;
					try {
						key = validateStorageKey(candidate);
					} catch {
						if (TEMPORARY_FILE_NAME_PATTERN.test(fileEntry.name)) {
							try {
								key = validateTemporaryStorageKey(candidate);
								temporary = true;
							} catch {
								continue;
							}
						}
					}
					if (!key || (after !== undefined && key <= after)) continue;
					if (listedCount() >= limit) {
						hasMore = true;
						break scan;
					}
					if (temporary) {
						const filePath = path.join(jobDirectory, fileEntry.name);
						try {
							const info = await lstat(filePath);
							if (info.isSymbolicLink()) {
								throw new StorageError('STORAGE_SYMLINK', 'Storage tree contains a symbolic link.');
							}
							if (!info.isFile()) continue;
							temporaryObjects.push({
								mtimeMs: info.mtimeMs,
								relativePath: key,
								sizeBytes: info.size
							});
						} catch (error) {
							if (error instanceof StorageError) throw error;
							if (isMissing(error)) continue;
							throw new StorageError(
								'STORAGE_IO_ERROR',
								'Storage object could not be inspected.',
								error as Error
							);
						}
					} else {
						try {
							objects.push(await this.stat(key));
						} catch (error) {
							if (error instanceof StorageError && error.code === 'STORAGE_NOT_FOUND') continue;
							throw error;
						}
					}
					lastCandidate = key;
				}
			}
		}
		return {
			emptyDirectories,
			nextAfter: hasMore ? lastCandidate : null,
			objects,
			temporaryObjects
		};
	}

	/** Delete only internal no-clobber staging files returned by listObjects(). */
	async deleteTemporary(relativePath: string): Promise<void> {
		validateTemporaryStorageKey(relativePath);
		const root = await this.getRootRealPath();
		const filePath = path.resolve(root, ...relativePath.split('/'));
		const relative = path.relative(root, filePath);
		if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
			throw new StorageError('STORAGE_PATH_ESCAPE', 'Temporary object escapes its root.');
		}
		const parent = path.dirname(filePath);
		let unlinked = false;
		try {
			const segments = path.relative(root, parent).split(path.sep).filter(Boolean);
			let current = root;
			for (const segment of segments) {
				current = path.join(current, segment);
				const segmentInfo = await lstat(current);
				if (segmentInfo.isSymbolicLink()) {
					throw new StorageError('STORAGE_SYMLINK', 'Temporary object path contains a symbolic link.');
				}
				if (!segmentInfo.isDirectory()) {
					throw new StorageError('STORAGE_NOT_REGULAR_FILE', 'Temporary object parent is not a directory.');
				}
			}
			const parentReal = await realpath(parent);
			const parentRelative = path.relative(root, parentReal);
			if (parentRelative.startsWith(`..${path.sep}`) || path.isAbsolute(parentRelative)) {
				throw new StorageError('STORAGE_PATH_ESCAPE', 'Temporary object escapes its root.');
			}
			const info = await lstat(filePath);
			if (info.isSymbolicLink()) throw new StorageError('STORAGE_SYMLINK', 'Temporary object is a symbolic link.');
			if (!info.isFile()) throw new StorageError('STORAGE_NOT_REGULAR_FILE', 'Temporary object is not a file.');
			await unlink(filePath);
			unlinked = true;
			await syncDirectory(parent);
		} catch (error) {
			if (error instanceof StorageError) throw error;
			if (isMissing(error)) return;
			throw new StorageError('STORAGE_IO_ERROR', 'Temporary object could not be deleted.', error as Error);
		} finally {
			if (unlinked) await this.pruneEmptyParents(relativePath);
		}
	}

	/** Remove only an empty canonical user or job directory returned by listObjects(). */
	async deleteEmptyDirectory(relativePath: string): Promise<boolean> {
		const validated = validateStorageDirectory(relativePath);
		const root = await this.getRootRealPath();
		const directory = path.resolve(root, ...validated.split('/'));
		const relative = path.relative(root, directory);
		if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
			throw new StorageError('STORAGE_PATH_ESCAPE', 'Storage directory escapes its root.');
		}
		const parent = path.dirname(directory);
		try {
			const segments = path.relative(root, directory).split(path.sep).filter(Boolean);
			let current = root;
			for (const segment of segments) {
				current = path.join(current, segment);
				const info = await lstat(current);
				if (info.isSymbolicLink()) {
					throw new StorageError('STORAGE_SYMLINK', 'Storage directory path contains a symbolic link.');
				}
				if (!info.isDirectory()) {
					throw new StorageError('STORAGE_NOT_REGULAR_FILE', 'Storage directory path is not a directory.');
				}
			}
			const directoryReal = await realpath(directory);
			const realRelative = path.relative(root, directoryReal);
			if (realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
				throw new StorageError('STORAGE_PATH_ESCAPE', 'Storage directory escapes its root.');
			}
			await rmdir(directory);
			await syncDirectory(parent);
		} catch (error) {
			if (error instanceof StorageError) throw error;
			if (isMissing(error) || isNotEmpty(error)) return false;
			throw new StorageError('STORAGE_IO_ERROR', 'Empty storage directory could not be deleted.', error as Error);
		}

		if (STORAGE_JOB_DIRECTORY_PATTERN.test(validated)) {
			try {
				await this.deleteEmptyDirectory(validated.split('/').slice(0, 2).join('/'));
			} catch {
				// Maintenance will rediscover an old empty user directory.
			}
		}
		return true;
	}

	async delete(key: string): Promise<void> {
		const target = await this.resolveKey(key);
		let unlinked = false;
		try {
			const info = await lstat(target.filePath);
			if (info.isSymbolicLink()) throw new StorageError('STORAGE_SYMLINK', 'Storage object is a symbolic link.');
			if (!info.isFile()) throw new StorageError('STORAGE_NOT_REGULAR_FILE', 'Storage object is not a regular file.');
			await unlink(target.filePath);
			unlinked = true;
			await syncDirectory(target.parent);
		} catch (error) {
			if (error instanceof StorageError) throw error;
			if (isMissing(error)) return;
			throw new StorageError('STORAGE_IO_ERROR', 'Storage object could not be deleted.', error as Error);
		} finally {
			if (unlinked) await this.pruneEmptyParents(target.key);
		}
	}

	/** Alias useful to callers that use remove terminology. */
	remove(key: string): Promise<void> {
		return this.delete(key);
	}
}

export { buildStorageKey, validateExtension, validateStorageKey, validateUuid } from './keys';
export { StorageError } from './errors';
