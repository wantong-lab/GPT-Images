export type StorageErrorCode =
	| 'STORAGE_INVALID_ID'
	| 'STORAGE_INVALID_EXTENSION'
	| 'STORAGE_INVALID_KEY'
	| 'STORAGE_PATH_ESCAPE'
	| 'STORAGE_SYMLINK'
	| 'STORAGE_NOT_FOUND'
	| 'STORAGE_KEY_EXISTS'
	| 'STORAGE_NOT_REGULAR_FILE'
	| 'STORAGE_INVALID_IMAGE'
	| 'STORAGE_IMAGE_TOO_LARGE'
	| 'STORAGE_IMAGE_DIMENSIONS'
	| 'STORAGE_ANIMATED_IMAGE'
	| 'STORAGE_IO_ERROR';

/**
 * Errors from the file store deliberately contain no resolved filesystem
 * path. Callers can safely map the stable code to a public API error.
 */
export class StorageError extends Error {
	readonly code: StorageErrorCode;

	constructor(code: StorageErrorCode, message: string, options?: ErrorOptions) {
		// Do not retain the underlying filesystem error: Node includes the
		// absolute path in its message/cause, which must never cross the API.
		super(message);
		void options;
		this.name = 'StorageError';
		this.code = code;
	}
}
