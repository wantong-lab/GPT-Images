#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
upstream=${1:?usage: $0 /path/to/new-api-checkout}
redis_addr=${IMAGE_TEST_REDIS_ADDR:-}

test -d "$upstream/.git"
expected_commit=$(sed -n 's/^commit=//p' "$root/integrations/new-api/UPSTREAM")
expected_tree=$(sed -n 's/^tree=//p' "$root/integrations/new-api/UPSTREAM")
test "$(git -C "$upstream" rev-parse HEAD^{commit})" = "$expected_commit"
test "$(git -C "$upstream" rev-parse HEAD^{tree})" = "$expected_tree"
test -z "$(git -C "$upstream" status --porcelain)"

while IFS= read -r file; do
	case "$file" in
		controller/*|middleware/*|model/*|router/*|types/*|web/default/*|web/classic/*) ;;
		*) printf '%s\n' "invalid overlay path: $file" >&2; exit 1 ;;
	esac
done < "$root/integrations/new-api/patches/FILES"

"$root/integrations/new-api/apply.sh" "$upstream"

if [ -z "$redis_addr" ]; then
	printf '%s\n' 'IMAGE_TEST_REDIS_ADDR is required; refusing to skip Redis contract tests.' >&2
	exit 2
fi

(cd "$upstream" && IMAGE_TEST_REDIS_ADDR="$redis_addr" go test -mod=readonly ./middleware ./model ./controller ./router -count=1)
(cd "$upstream" && IMAGE_TEST_REDIS_ADDR="$redis_addr" go test -mod=readonly -race ./middleware ./model ./controller ./router -run 'TestImage' -count=1)
(cd "$upstream" && go vet ./middleware ./model ./controller ./router)
