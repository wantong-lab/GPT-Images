import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const MIN_SECRET_BYTES = 32;
const MAX_SECRET_BYTES = 4_096;

export class SecretFileError extends Error {
	constructor() {
		super('Service secret is unavailable');
		this.name = 'SecretFileError';
	}
}

export async function readSecretFile(path: string): Promise<Buffer> {
	if (!isAbsolute(path)) throw new SecretFileError();

	let handle;
	try {
		handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size < MIN_SECRET_BYTES || stat.size > MAX_SECRET_BYTES) {
			throw new SecretFileError();
		}
		if ((stat.mode & 0o022) !== 0) throw new SecretFileError();
		const effectiveUserId = process.geteuid?.();
		if (stat.uid !== 0 && effectiveUserId !== undefined && stat.uid !== effectiveUserId) {
			throw new SecretFileError();
		}

		const secret = await handle.readFile();
		if (secret.byteLength < MIN_SECRET_BYTES || secret.byteLength > MAX_SECRET_BYTES) {
			secret.fill(0);
			throw new SecretFileError();
		}
		return secret;
	} catch (error) {
		if (error instanceof SecretFileError) throw error;
		throw new SecretFileError();
	} finally {
		await handle?.close().catch(() => undefined);
	}
}
