#!/usr/bin/env bash
# Fetches the ai-tells rules that .github/vale/packages.ini pins, into the
# .github/vale/styles this repository commits. Run it on a machine with
# network, then commit what changed: no check downloads a rule, because
# .vale.ini declares no package.
#
# noslop is this repository's own style, so nothing fetches it.
#
# Usage: scripts/vendor-vale-styles.sh
# Exit:  0 vale fetched the pinned release, 1 it could not.

set -euo pipefail

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
pin=$here/.github/vale/packages.ini

if ! command -v vale >/dev/null 2>&1; then
	echo "vendor-vale-styles: vale is not installed" >&2
	exit 1
fi

vale --no-global --config "$pin" sync
printf '\nWhat changed under .github/vale/styles:\n'
git -C "$here" status --short -- .github/vale/styles
