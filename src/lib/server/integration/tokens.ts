import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const OPAQUE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function createOpaqueToken(): string {
	return randomBytes(32).toString('base64url');
}

export function hashRestrictedToken(value: string): Buffer | undefined {
	if (!OPAQUE_TOKEN.test(value)) return undefined;
	const decoded = Buffer.from(value, 'base64url');
	try {
		if (decoded.byteLength !== 32 || decoded.toString('base64url') !== value) return undefined;
		return createHash('sha256').update(value, 'utf8').digest();
	} finally {
		decoded.fill(0);
	}
}

export function restrictedTokenMatches(value: string, expectedHash: Buffer): boolean {
	const actualHash = hashRestrictedToken(value);
	if (!actualHash || expectedHash.byteLength !== 32) {
		actualHash?.fill(0);
		return false;
	}
	try {
		return timingSafeEqual(actualHash, expectedHash);
	} finally {
		actualHash.fill(0);
	}
}
