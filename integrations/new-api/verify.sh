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
		common/constants.go|relay/channel/api_request.go|relay/channel/image_worker_request_test.go|relay/common/billing.go|relay/image_handler.go|relay/image_worker_relay_test.go|service/billing_session.go|service/billing_session_image_test.go|service/funding_source.go|service/http.go|service/image_worker_header_test.go|service/text_quota.go|service/violation_fee.go) ;;
		controller/*|middleware/*|model/*|router/*|types/*|web/default/*|web/classic/*) ;;
		*) printf '%s\n' "invalid overlay path: $file" >&2; exit 1 ;;
	esac
done < "$root/integrations/new-api/patches/FILES"

"$root/integrations/new-api/apply.sh" "$upstream"

if [ -z "$redis_addr" ]; then
	printf '%s\n' 'IMAGE_TEST_REDIS_ADDR is required; refusing to skip Redis contract tests.' >&2
	exit 2
fi

(cd "$upstream" && IMAGE_TEST_REDIS_ADDR="$redis_addr" go test -mod=readonly ./common ./middleware ./model ./controller ./relay ./relay/channel ./service ./router -count=1)
(cd "$upstream" && IMAGE_TEST_REDIS_ADDR="$redis_addr" go test -mod=readonly -race ./common ./middleware ./model ./controller ./relay ./relay/channel ./service ./router -run 'TestImage' -count=1)
# rc.20 common has pre-existing copylocks and hostport findings outside this
# overlay; keep all other analyzers enabled there and run full vet elsewhere.
(cd "$upstream" && go vet -copylocks=false -hostport=false ./common)
(cd "$upstream" && go vet ./middleware ./model ./controller ./relay ./relay/channel ./service ./router)
