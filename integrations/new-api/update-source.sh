#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
source_meta="$root/integrations/new-api/source-upstream.conf"
source_prefix=$(sed -n 's/^source_prefix=//p' "$source_meta")
repository=$(sed -n 's/^repository=//p' "$source_meta")
ref=${1:?usage: $0 <upstream-tag-or-commit>}

[ -n "$source_prefix" ]
[ -n "$repository" ]

if ! git -C "$root" diff --quiet || ! git -C "$root" diff --cached --quiet; then
	printf '%s\n' 'working tree must be clean before updating the New API subtree' >&2
	exit 1
fi

printf '%s\n' "merging $repository ref $ref into $source_prefix"
git -C "$root" subtree pull --prefix="$source_prefix" "$repository" "$ref"

upstream_commit=$(git -C "$root" rev-parse HEAD^2^{commit})
upstream_tree=$(git -C "$root" rev-parse "$upstream_commit^{tree}")
integrated_tree=$(git -C "$root" rev-parse "HEAD:$source_prefix")

temporary="$source_meta.tmp.$$"
trap 'rm -f "$temporary"' EXIT HUP INT TERM
{
	printf 'repository=%s\n' "$repository"
	printf 'source_prefix=%s\n' "$source_prefix"
	printf 'upstream_tag=%s\n' "$ref"
	printf 'upstream_commit=%s\n' "$upstream_commit"
	printf 'upstream_tree=%s\n' "$upstream_tree"
	printf 'integrated_tree=%s\n' "$integrated_tree"
	printf 'integration_mode=git-subtree\n'
	printf 'overlay_series=patches/series\n'
} > "$temporary"
mv "$temporary" "$source_meta"
git -C "$root" add "$source_meta"
trap - EXIT HUP INT TERM

printf '%s\n' "updated upstream_commit=$upstream_commit"
printf '%s\n' "integrated_tree=$integrated_tree"
printf '%s\n' 'review conflicts and the staged metadata, then create the application commit.'
