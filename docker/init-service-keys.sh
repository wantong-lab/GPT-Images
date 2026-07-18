#!/bin/sh

# This service owns first-run key creation. It deliberately never repairs an
# incomplete key set: regenerating only part of a paired installation could
# silently break authentication or pair unrelated values.
set -eu
umask 077

KEY_OWNER_UID="${KEY_OWNER_UID:-1000}"
KEY_OWNER_GID="${KEY_OWNER_GID:-1000}"
WEB_KEY_DIR="${WEB_KEY_DIR:-/keys/web}"
WORKER_KEY_DIR="${WORKER_KEY_DIR:-/keys/worker}"
PAIRING_KEY_DIR="${PAIRING_KEY_DIR:-/keys/pairing}"

WEB_KEY_FILE="${WEB_KEY_DIR}/image_sso_hmac"
WORKER_KEY_FILE="${WORKER_KEY_DIR}/image_worker_hmac"
PAIRING_WEB_KEY_FILE="${PAIRING_KEY_DIR}/image_sso_hmac"
PAIRING_WORKER_KEY_FILE="${PAIRING_KEY_DIR}/image_worker_hmac"
LOCK_DIR="${PAIRING_KEY_DIR}/.image-key-init.lock"

fatal() {
	printf '%s\n' "image-key-init: $*" >&2
	exit 1
}

case "$KEY_OWNER_UID" in
	'' | *[!0-9]*) fatal "KEY_OWNER_UID must be a numeric uid" ;;
esac
case "$KEY_OWNER_GID" in
	'' | *[!0-9]*) fatal "KEY_OWNER_GID must be a numeric gid" ;;
esac

ensure_directory() {
	directory="$1"
	if [ -L "$directory" ] || { [ -e "$directory" ] && [ ! -d "$directory" ]; }; then
		fatal "key directory is not a real directory: $directory"
	fi
	mkdir -p "$directory" || fatal "could not create key directory: $directory"
}

path_exists() {
	[ -e "$1" ] || [ -L "$1" ]
}

is_valid_secret_file() {
	secret_file="$1"
	if [ -L "$secret_file" ] || [ ! -f "$secret_file" ]; then
		return 1
	fi

	node -e '
		let content = Buffer.alloc(0);
		process.stdin.on("data", (chunk) => {
			content = Buffer.concat([content, chunk]);
		});
		process.stdin.on("end", () => {
			const text = content.toString("utf8");
		process.exit(content.length === 64 && /^[a-f0-9]{64}$/.test(text) ? 0 : 1);
		});
	' < "$secret_file"
}

read_valid_secret() {
	secret_file="$1"
	is_valid_secret_file "$secret_file" || return 1
	head -c 64 "$secret_file"
}

generate_secret() {
	node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))'
}

normalize_runtime_permissions() {
	directory="$1"
	secret_file="$2"
	chown "$KEY_OWNER_UID:$KEY_OWNER_GID" "$directory" "$secret_file" || fatal "could not set key ownership"
	chmod 0700 "$directory" || fatal "could not secure key directory"
	chmod 0400 "$secret_file" || fatal "could not secure key file"
}

normalize_pairing_permissions() {
	chown "$KEY_OWNER_UID:$KEY_OWNER_GID" "$PAIRING_KEY_DIR" "$PAIRING_WEB_KEY_FILE" "$PAIRING_WORKER_KEY_FILE" || fatal "could not set pairing key ownership"
	chmod 0700 "$PAIRING_KEY_DIR" || fatal "could not secure pairing key directory"
	chmod 0400 "$PAIRING_WEB_KEY_FILE" "$PAIRING_WORKER_KEY_FILE" || fatal "could not secure pairing key files"
}

write_secret() {
	directory="$1"
	destination="$2"
	secret="$3"
	temporary_file="$(mktemp "$directory/.image-key-init.XXXXXX")" || fatal "could not create temporary key file"
	if ! printf '%s' "$secret" > "$temporary_file"; then
		rm -f "$temporary_file"
		fatal "could not write temporary key file"
	fi
	chown "$KEY_OWNER_UID:$KEY_OWNER_GID" "$temporary_file" || {
		rm -f "$temporary_file"
		fatal "could not set temporary key ownership"
	}
	chmod 0400 "$temporary_file" || {
		rm -f "$temporary_file"
		fatal "could not secure temporary key file"
	}
	mv "$temporary_file" "$destination" || {
		rm -f "$temporary_file"
		fatal "could not commit key file"
	}
}

ensure_directory "$WEB_KEY_DIR"
ensure_directory "$WORKER_KEY_DIR"
ensure_directory "$PAIRING_KEY_DIR"

# mkdir is an atomic lock across the pairing volume. A stale lock after a
# killed initializer is intentionally fail-closed and requires inspection.
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
	fatal "another initializer is running or a previous initialization was interrupted"
fi
cleanup_lock() {
	rmdir "$LOCK_DIR" 2>/dev/null || true
}
trap cleanup_lock 0
trap 'exit 1' HUP INT TERM

runtime_key_count=0
for secret_file in "$WEB_KEY_FILE" "$WORKER_KEY_FILE"; do
	if path_exists "$secret_file"; then
		runtime_key_count=$((runtime_key_count + 1))
	fi
done

pairing_key_count=0
for secret_file in "$PAIRING_WEB_KEY_FILE" "$PAIRING_WORKER_KEY_FILE"; do
	if path_exists "$secret_file"; then
		pairing_key_count=$((pairing_key_count + 1))
	fi
done

if [ "$runtime_key_count" -eq 0 ] && [ "$pairing_key_count" -eq 0 ]; then
	web_secret="$(generate_secret)" || fatal "could not generate Web service key"
	worker_secret="$(generate_secret)" || fatal "could not generate Worker service key"
	[ "$web_secret" != "$worker_secret" ] || fatal "generated service keys unexpectedly match"

	write_secret "$WEB_KEY_DIR" "$WEB_KEY_FILE" "$web_secret"
	write_secret "$WORKER_KEY_DIR" "$WORKER_KEY_FILE" "$worker_secret"
	write_secret "$PAIRING_KEY_DIR" "$PAIRING_WEB_KEY_FILE" "$web_secret"
	write_secret "$PAIRING_KEY_DIR" "$PAIRING_WORKER_KEY_FILE" "$worker_secret"
	normalize_runtime_permissions "$WEB_KEY_DIR" "$WEB_KEY_FILE"
	normalize_runtime_permissions "$WORKER_KEY_DIR" "$WORKER_KEY_FILE"
	normalize_pairing_permissions
	sync
	printf '%s\n' 'image-key-init: generated isolated Web and Worker service keys'
	exit 0
fi

if [ "$runtime_key_count" -ne 2 ]; then
	fatal "runtime key set is incomplete; refusing to regenerate service keys"
fi

web_secret="$(read_valid_secret "$WEB_KEY_FILE")" || fatal "Web runtime key is invalid"
worker_secret="$(read_valid_secret "$WORKER_KEY_FILE")" || fatal "Worker runtime key is invalid"
[ "$web_secret" != "$worker_secret" ] || fatal "Web and Worker runtime keys must differ"

case "$pairing_key_count" in
	0)
		# A successful first pairing deletes both temporary copies. Keep that
		# terminal state idempotent instead of recreating secrets on restart.
		normalize_runtime_permissions "$WEB_KEY_DIR" "$WEB_KEY_FILE"
		normalize_runtime_permissions "$WORKER_KEY_DIR" "$WORKER_KEY_FILE"
		chown "$KEY_OWNER_UID:$KEY_OWNER_GID" "$PAIRING_KEY_DIR" || fatal "could not set pairing directory ownership"
		chmod 0700 "$PAIRING_KEY_DIR" || fatal "could not secure pairing key directory"
		printf '%s\n' 'image-key-init: verified paired runtime service keys'
		;;
	2)
		pairing_web_secret="$(read_valid_secret "$PAIRING_WEB_KEY_FILE")" || fatal "Web pairing key is invalid"
		pairing_worker_secret="$(read_valid_secret "$PAIRING_WORKER_KEY_FILE")" || fatal "Worker pairing key is invalid"
		[ "$web_secret" = "$pairing_web_secret" ] || fatal "Web pairing key does not match runtime key"
		[ "$worker_secret" = "$pairing_worker_secret" ] || fatal "Worker pairing key does not match runtime key"
		normalize_runtime_permissions "$WEB_KEY_DIR" "$WEB_KEY_FILE"
		normalize_runtime_permissions "$WORKER_KEY_DIR" "$WORKER_KEY_FILE"
		normalize_pairing_permissions
		printf '%s\n' 'image-key-init: verified pending pairing service keys'
		;;
	*)
		fatal "pairing key set is incomplete; refusing to regenerate service keys"
		;;
esac
