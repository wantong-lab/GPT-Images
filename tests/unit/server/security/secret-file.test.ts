import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readSecretFile, SecretFileError } from '$lib/server/security/secret-file';

const directories: string[] = [];

async function fixture(): Promise<{ directory: string; path: string; secret: Buffer }> {
	const directory = await mkdtemp(join(tmpdir(), 'gpt-images-secret-'));
	directories.push(directory);
	const path = join(directory, 'secret');
	const secret = Buffer.from('s'.repeat(32));
	await writeFile(path, secret, { mode: 0o600 });
	return { directory, path, secret };
}

afterEach(async () => {
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })));
});

describe('service secret files', () => {
	it('reads a private regular file without changing the bytes', async () => {
		const { path, secret } = await fixture();
		const loaded = await readSecretFile(path);
		expect(loaded).toEqual(secret);
		loaded.fill(0);
	});

	it('rejects relative paths, short and oversized values', async () => {
		await expect(readSecretFile('relative-secret')).rejects.toBeInstanceOf(SecretFileError);
		const { path } = await fixture();
		await writeFile(path, 'short', { mode: 0o600 });
		await expect(readSecretFile(path)).rejects.toBeInstanceOf(SecretFileError);
		await writeFile(path, Buffer.alloc(4097), { mode: 0o600 });
		await expect(readSecretFile(path)).rejects.toBeInstanceOf(SecretFileError);
	});

	it('rejects group/world-writable files and symbolic links', async () => {
		const { directory, path } = await fixture();
		await chmod(path, 0o622);
		await expect(readSecretFile(path)).rejects.toBeInstanceOf(SecretFileError);

		await chmod(path, 0o600);
		const link = join(directory, 'secret-link');
		await symlink(path, link);
		await expect(readSecretFile(link)).rejects.toBeInstanceOf(SecretFileError);
	});

	it('never includes the path or contents in its public error', async () => {
		const missing = join(tmpdir(), 'missing-super-secret-value');
		const error = await readSecretFile(missing).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(SecretFileError);
		expect(String(error)).not.toContain(missing);
		expect(String(error)).not.toContain('super-secret-value');
	});
});
