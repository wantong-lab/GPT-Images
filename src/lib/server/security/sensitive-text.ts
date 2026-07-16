export const REDACTED_VALUE = '[REDACTED]';

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
// A raw key remains sensitive when embedded in other text; `\b` is also bypassable with `_`.
const RAW_API_KEY = /sk-[A-Za-z0-9_-]{8,}/i;
const BEARER_CREDENTIAL = /(?:^|[^A-Za-z0-9])bearer(?:\s+|%20|[_:=-]+)[A-Za-z0-9._~+/=-]{4,}/i;
const LABELED_CREDENTIAL =
	/(?:api[_-]?key|authorization|cookie|credential|password|private[_-]?key|secret|session[_-]?token)\s*[:=]\s*[^\s,;]+/i;
const CONNECTION_CREDENTIAL = /(?:postgres(?:ql)?|rediss?):\/\/[^\s/@]+@/i;
const QUERY_CREDENTIAL = /[?&](?:ticket|token|key|secret|password|state|nonce|signature)=[^&#\s]+/i;
const REQUEST_ID_CREDENTIAL_HINT =
	/(?:sk-|api[_-]?key|authorization|bearer|cookie|credential|password|secret|session[_-]?token)/i;

const SENSITIVE_TEXT_DETECTORS = [
	RAW_API_KEY,
	BEARER_CREDENTIAL,
	LABELED_CREDENTIAL,
	CONNECTION_CREDENTIAL,
	QUERY_CREDENTIAL
] as const;

const SENSITIVE_TEXT_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
	[/sk-[A-Za-z0-9_-]{8,}/gi, REDACTED_VALUE],
	[
		/(^|[^A-Za-z0-9])bearer(?:\s+|%20|[_:=-]+)[A-Za-z0-9._~+/=-]{4,}/gi,
		`$1${REDACTED_VALUE}`
	],
	[/\b((?:postgres(?:ql)?|rediss?):\/\/)[^\s/@]+@/gi, `$1${REDACTED_VALUE}@`],
	[
		/([?&](?:ticket|token|key|secret|password|state|nonce|signature)=)[^&#\s]+/gi,
		`$1${REDACTED_VALUE}`
	],
	[
		/((?:api[_-]?key|authorization|cookie|credential|password|private[_-]?key|secret|session[_-]?token)\s*[:=]\s*)[^\s,;]+/gi,
		`$1${REDACTED_VALUE}`
	]
];

export function containsSensitiveText(value: string): boolean {
	return SENSITIVE_TEXT_DETECTORS.some((pattern) => pattern.test(value));
}

export function hasControlCharacters(value: string): boolean {
	return [...value].some((character) => {
		const code = character.charCodeAt(0);
		return code <= 0x1f || code === 0x7f;
	});
}

export function isSafeExternalText(value: string): boolean {
	return value === value.trim() && !hasControlCharacters(value) && !containsSensitiveText(value);
}

export function redactSensitiveText(value: string): string {
	return SENSITIVE_TEXT_REPLACEMENTS.reduce(
		(redacted, [pattern, replacement]) => redacted.replace(pattern, replacement),
		value
	);
}

export function safeRequestId(value: unknown): string {
	if (
		typeof value === 'string' &&
		REQUEST_ID.test(value) &&
		!REQUEST_ID_CREDENTIAL_HINT.test(value) &&
		!containsSensitiveText(value)
	) {
		return value;
	}
	return crypto.randomUUID();
}
