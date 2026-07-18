#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
upstream=${1:?usage: $0 /path/to/new-api-checkout}
patch_dir="$root/integrations/new-api/patches"
fixture_source="$root/integrations/new-api/fixtures/hmac-golden.json"
fixture_target="middleware/testdata/image_hmac_golden.json"
protocol_fixture_source="$root/integrations/new-api/fixtures/integration-protocol-golden.json"
protocol_fixture_target="controller/testdata/image_integration_protocol_golden.json"

test -d "$upstream/.git"
expected_commit=$(sed -n 's/^commit=//p' "$root/integrations/new-api/UPSTREAM")
actual_commit=$(git -C "$upstream" rev-parse HEAD^{commit})
test "$actual_commit" = "$expected_commit"

# Applying the overlay must be reproducible from an untouched upstream tree.
test -z "$(git -C "$upstream" status --porcelain)"

while IFS= read -r patch_name; do
	[ -n "$patch_name" ] || continue
	patch_path="$patch_dir/$patch_name"
	test -f "$patch_path"
	expected_patch_sha=$(sed -n "s/^${patch_name}=//p" "$patch_dir/SHA256SUMS")
	actual_patch_sha=$(shasum -a 256 "$patch_path" | awk '{print $1}')
	test "$actual_patch_sha" = "$expected_patch_sha"
	git -C "$upstream" apply --check --index "$patch_path"
	git -C "$upstream" apply --index "$patch_path"
done < "$patch_dir/series"

test -f "$fixture_source"
test ! -e "$upstream/$fixture_target"
expected_fixture_sha=$(sed -n 's/^fixture_hmac_golden=//p' "$patch_dir/SHA256SUMS")
actual_fixture_sha=$(shasum -a 256 "$fixture_source" | awk '{print $1}')
test -n "$expected_fixture_sha"
test "$actual_fixture_sha" = "$expected_fixture_sha"
mkdir -p "$upstream/middleware/testdata"
cp "$fixture_source" "$upstream/$fixture_target"
git -C "$upstream" add "$fixture_target"

test -f "$protocol_fixture_source"
test ! -e "$upstream/$protocol_fixture_target"
expected_protocol_fixture_sha=$(sed -n 's/^fixture_integration_protocol=//p' "$patch_dir/SHA256SUMS")
actual_protocol_fixture_sha=$(shasum -a 256 "$protocol_fixture_source" | awk '{print $1}')
test -n "$expected_protocol_fixture_sha"
test "$actual_protocol_fixture_sha" = "$expected_protocol_fixture_sha"
mkdir -p "$upstream/controller/testdata"
cp "$protocol_fixture_source" "$upstream/$protocol_fixture_target"
git -C "$upstream" add "$protocol_fixture_target"

git -C "$upstream" diff --cached --check

expected_files=$(sed '/^[[:space:]]*$/d' "$patch_dir/FILES")
actual_files=$(git -C "$upstream" diff --cached --name-only | sort)
test "$actual_files" = "$(printf '%s\n' "$expected_files" | sort)"
test "$(git -C "$upstream" write-tree)" = "$(sed -n 's/^result_tree=//p' "$patch_dir/SHA256SUMS")"
