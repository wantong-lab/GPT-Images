import { isIP } from 'node:net';
import { lookup as nodeLookup } from 'node:dns/promises';

import ipaddr from 'ipaddr.js';

export class UrlSecurityError extends Error {
	constructor(message = 'URL configuration is not allowed') {
		super(message);
		this.name = 'UrlSecurityError';
	}
}

export interface DnsRecord {
	address: string;
	family: number;
}
export type DnsResolver = (hostname: string) => Promise<readonly DnsRecord[]>;

export interface PinnedTarget {
	address: string;
	family: 4 | 6;
	origin: string;
	port?: number;
	protocol: 'http:' | 'https:';
	requestHost: string;
	serverName: string;
}

export interface PinnedPublicUrl {
	path: string;
	target: PinnedTarget;
}

function parseRootUrl(value: string, protocols: ReadonlySet<string>): URL {
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		throw new UrlSecurityError();
	}

	if (!protocols.has(parsed.protocol)) throw new UrlSecurityError();
	if (!parsed.hostname || parsed.username || parsed.password) throw new UrlSecurityError();
	if (parsed.pathname !== '/' || parsed.search || parsed.hash) throw new UrlSecurityError();
	if (parsed.port === '0') throw new UrlSecurityError();

	return parsed;
}

function hostnameWithoutBrackets(hostname: string): string {
	return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

export function isAllowedInternalAddress(value: string): boolean {
	let address: ipaddr.IPv4 | ipaddr.IPv6;
	try {
		address = ipaddr.parse(value);
	} catch {
		return false;
	}

	if (address.kind() === 'ipv4') return address.range() === 'private';
	return address.range() === 'uniqueLocal';
}

export function isAllowedPublicAddress(value: string): boolean {
	try {
		// process() converts IPv4-mapped IPv6 before range classification, so a
		// mapped loopback/private address cannot pass as public IPv6.
		return ipaddr.process(value).range() === 'unicast';
	} catch {
		return false;
	}
}

export function validatePublicOrigin(value: string): string {
	return parseRootUrl(value, new Set(['https:'])).origin;
}

/** Public browser origin: HTTPS in production, with private literal HTTP for isolated test/VPS setups. */
export function validateNewApiPublicOrigin(value: string): string {
	const parsed = parseRootUrl(value, new Set(['http:', 'https:']));
	if (parsed.protocol === 'https:') return parsed.origin;
	const hostname = hostnameWithoutBrackets(parsed.hostname);
	if (isIP(hostname) === 0) throw new UrlSecurityError();
	let range: string;
	try {
		range = ipaddr.process(hostname).range();
	} catch {
		throw new UrlSecurityError();
	}
	if (range !== 'private' && range !== 'uniqueLocal' && range !== 'loopback') {
		throw new UrlSecurityError();
	}
	return parsed.origin;
}

export function validateApplicationOrigin(value: string, production: boolean): string {
	const protocols = production ? new Set(['https:']) : new Set(['http:', 'https:']);
	return parseRootUrl(value, protocols).origin;
}

export function validateInternalBaseUrl(value: string): string {
	const parsed = parseRootUrl(value, new Set(['http:', 'https:']));
	const hostname = hostnameWithoutBrackets(parsed.hostname);
	if (isIP(hostname) !== 0 && !isAllowedInternalAddress(hostname)) throw new UrlSecurityError();
	return parsed.origin;
}

export function assertDistinctNewApiOrigins(publicUrl: string, internalUrl: string): void {
	if (validatePublicOrigin(publicUrl) === validateInternalBaseUrl(internalUrl)) {
		throw new UrlSecurityError('Public and internal New API origins must differ');
	}
}

const defaultResolver: DnsResolver = async (hostname) =>
	nodeLookup(hostname, { all: true, verbatim: true }) as Promise<DnsRecord[]>;

export async function resolvePinnedInternalTarget(
	baseUrl: string,
	resolver: DnsResolver = defaultResolver
): Promise<PinnedTarget> {
	const origin = validateInternalBaseUrl(baseUrl);
	const parsed = new URL(origin);
	const hostname = hostnameWithoutBrackets(parsed.hostname);
	const literalFamily = isIP(hostname);
	let resolved: readonly DnsRecord[];
	try {
		resolved = literalFamily
			? [{ address: hostname, family: literalFamily as 4 | 6 }]
			: await resolver(hostname);
	} catch {
		throw new UrlSecurityError('Internal hostname could not be resolved');
	}

	if (resolved.length === 0) throw new UrlSecurityError('Internal hostname did not resolve');
	for (const result of resolved) {
		if ((result.family !== 4 && result.family !== 6) || !isAllowedInternalAddress(result.address)) {
			throw new UrlSecurityError('Internal hostname resolved outside the private network');
		}
	}

	const selected = resolved[0];
	if (!selected) throw new UrlSecurityError('Internal hostname did not resolve');

	return {
		address: ipaddr.parse(selected.address).toNormalizedString(),
		family: selected.family as 4 | 6,
		origin,
		port: parsed.port ? Number(parsed.port) : undefined,
		protocol: parsed.protocol as 'http:' | 'https:',
		requestHost: parsed.host,
		serverName: hostname
	};
}

/** Resolve an untrusted HTTPS result URL and pin one fully-public DNS answer. */
export async function resolvePinnedPublicUrl(
	value: string,
	resolver: DnsResolver = defaultResolver
): Promise<PinnedPublicUrl> {
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		throw new UrlSecurityError('Temporary image URL is invalid');
	}
	if (
		parsed.protocol !== 'https:' ||
		!parsed.hostname ||
		parsed.username ||
		parsed.password ||
		parsed.hash ||
		parsed.port === '0'
	) {
		throw new UrlSecurityError('Temporary image URL is not allowed');
	}

	const hostname = hostnameWithoutBrackets(parsed.hostname);
	const literalFamily = isIP(hostname);
	let resolved: readonly DnsRecord[];
	try {
		resolved = literalFamily
			? [{ address: hostname, family: literalFamily as 4 | 6 }]
			: await resolver(hostname);
	} catch {
		throw new UrlSecurityError('Temporary image hostname could not be resolved');
	}
	if (resolved.length === 0) throw new UrlSecurityError('Temporary image hostname did not resolve');
	for (const result of resolved) {
		if ((result.family !== 4 && result.family !== 6) || !isAllowedPublicAddress(result.address)) {
			throw new UrlSecurityError('Temporary image hostname resolved outside the public network');
		}
	}

	const selected = resolved[0];
	if (!selected) throw new UrlSecurityError('Temporary image hostname did not resolve');
	const selectedAddress = ipaddr.process(selected.address);
	return {
		path: `${parsed.pathname}${parsed.search}`,
		target: {
			address: selectedAddress.toNormalizedString(),
			family: selectedAddress.kind() === 'ipv4' ? 4 : 6,
			origin: parsed.origin,
			port: parsed.port ? Number(parsed.port) : undefined,
			protocol: 'https:',
			requestHost: parsed.host,
			serverName: hostname
		}
	};
}
