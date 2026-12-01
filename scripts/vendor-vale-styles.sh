#!/usr/bin/env bash
# Fetches the ai-tells rules that .github/vale/packages.ini pins, into the
# .github/vale/styles this repository commits. Run it on a machine with
# network, then commit what changed: no check downloads a rule, because
# .vale.ini declares no package.
#
# It also writes .github/vale/LICENSE-ai-tells, the upstream MIT notice, which
# the license asks to travel with every copy. The release zip holds no LICENSE,
# so the notice comes from the LICENSE of the pinned tag's source archive.
#
# noslop is this repository's own style, so nothing fetches it.
#
# Usage: scripts/vendor-vale-styles.sh
# Exit:  0 vale fetched the pinned release and the notice was written, 1 either failed.

set -euo pipefail

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
pin=$here/.github/vale/packages.ini
notice=$here/.github/vale/LICENSE-ai-tells

if ! command -v vale >/dev/null 2>&1; then
	echo "vendor-vale-styles: vale is not installed" >&2
	exit 1
fi

# The release the packages pin, as v1.34.0, and the source archive that carries its LICENSE.
version=$(grep -m 1 -oE 'releases/download/v[0-9]+\.[0-9]+\.[0-9]+/ai-tells\.zip' "$pin" || true)
version=${version#*download/}
version=${version%%/*}
if [[ -z $version ]]; then
	echo "vendor-vale-styles: $pin pins no ai-tells release, so there is no notice to fetch" >&2
	exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

archive=$tmp/vale-ai-tells.tar.gz
license=$tmp/LICENSE
if ! curl -fsSL -o "$archive" "https://github.com/tbhb/vale-ai-tells/archive/refs/tags/$version.tar.gz" ||
	! tar -xzOf "$archive" "vale-ai-tells-${version#v}/LICENSE" >"$license"; then
	echo "vendor-vale-styles: could not fetch $version's LICENSE, so $notice was left as it is" >&2
	exit 1
fi

vale --no-global --config "$pin" sync

{
	printf 'The styles ai-tells and ai-tells-experimental in .github/vale/styles are\n'
	printf 'copied from tbhb/vale-ai-tells %s, under the license below.\n' "$version"
	printf '\n'
	cat "$license"
} >"$notice"

printf '\nWhat changed under .github/vale:\n'
git -C "$here" status --short -- .github/vale/styles "$notice"
