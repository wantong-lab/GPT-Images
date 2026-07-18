#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
target=${1:?usage: $0 /path/to/empty-target}
metadata="$root/integrations/new-api/UPSTREAM"

if [ -e "$target" ]; then
	printf '%s\n' "target already exists: $target" >&2
	exit 1
fi

repository=$(sed -n 's/^repository=//p' "$metadata")
commit=$(sed -n 's/^commit=//p' "$metadata")
if [ -z "$repository" ] || [ -z "$commit" ]; then
	printf '%s\n' 'invalid integrations/new-api/UPSTREAM metadata' >&2
	exit 1
fi

mkdir -p "$target"
git -C "$target" init --quiet
git -C "$target" remote add origin "$repository"
git -C "$target" fetch --depth 1 origin "$commit"
git -C "$target" checkout --detach --quiet FETCH_HEAD

test "$(git -C "$target" rev-parse HEAD^{commit})" = "$commit"
"$root/integrations/new-api/apply.sh" "$target"

printf '%s\n' "prepared New API rc.20 overlay at $target"
