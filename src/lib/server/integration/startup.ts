import { randomUUID } from 'node:crypto';

import { IntegrationStateError } from './errors';
import { getModelReadinessRuntime } from './model-readiness-runtime';
import { getIntegrationRuntime } from './runtime';
import type { IssuedRestrictedCredential } from './service';

export type InitializationCredentialIssuer = (
	requestId: string
) => Promise<IssuedRestrictedCredential>;

export interface IntegrationWebStartupOptions {
	issueCredential?: InitializationCredentialIssuer;
	requestIdFactory?: () => string;
	writeInitializationLine?: (line: string) => void;
}

export interface IntegrationWebProcessStartupOptions extends IntegrationWebStartupOptions {
	startReadiness?: () => void;
}

export type IntegrationWebStartupResult = 'closed' | 'issued';

function issueCredential(requestId: string): Promise<IssuedRestrictedCredential> {
	return getIntegrationRuntime().service.issueInitializationCredential(requestId);
}

function writeInitializationLine(line: string): void {
	console.info(line);
}

function initializationLine(issued: IssuedRestrictedCredential): string {
	return `文生图平台初始化令牌（epoch ${issued.epoch}，仅本次 image-web 启动显示，有效期至 ${issued.expiresAt.toISOString()}）：${issued.token}`;
}

/**
 * Rotate the setup credential before SvelteKit starts accepting requests.
 * This intentionally bypasses the structured logger for the single plaintext
 * credential line; every later application log remains subject to redaction.
 */
export async function initializeIntegrationOnWebStartup(
	options: IntegrationWebStartupOptions = {}
): Promise<IntegrationWebStartupResult> {
	const issue = options.issueCredential ?? issueCredential;
	try {
		const issued = await issue((options.requestIdFactory ?? randomUUID)());
		(options.writeInitializationLine ?? writeInitializationLine)(initializationLine(issued));
		return 'issued';
	} catch (error) {
		if (error instanceof IntegrationStateError && error.code === 'setup_closed') return 'closed';
		throw error;
	}
}

function startReadiness(): void {
	getModelReadinessRuntime().dispatcher.start();
}

export async function initializeIntegrationWebProcess(
	options: IntegrationWebProcessStartupOptions = {}
): Promise<IntegrationWebStartupResult> {
	const result = await initializeIntegrationOnWebStartup(options);
	(options.startReadiness ?? startReadiness)();
	return result;
}
