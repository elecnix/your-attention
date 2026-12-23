#!/usr/bin/env bash
# Fetches the page's text font into web/fonts: IBM Plex Sans at its ExtraLight
# weight, from the npm package IBM publishes, at the version pinned below. Run
# it on a machine with network, then commit what changed. It writes the files
# listed here over the ones of the same name, and touches no other file.
#
# IBM splits the face by script, and these are its files byte for byte. The
# license reserves the name Plex, so a subset cut here would need another name.
# The page loads the Latin file and fetches another when a card uses its
# characters. The ranges in web/style.css come from the package's own
# IBMPlexSans-ExtraLight.css, so compare them after a version change.
#
# Usage: scripts/vendor-plex.sh
# Exit:  0 the files and their license were written, not 0 when a step failed.

set -euo pipefail

version=2.0.0
files=(
	IBMPlexSans-ExtraLight-Latin1.woff2
	IBMPlexSans-ExtraLight-Latin2.woff2
	IBMPlexSans-ExtraLight-Latin3.woff2
	IBMPlexSans-ExtraLight-Pi.woff2
	IBMPlexSans-ExtraLight-Cyrillic.woff2
	IBMPlexSans-ExtraLight-Greek.woff2
)

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
# The download goes in npm's own ignored folder, where the next run writes over it.
tmp=$here/node_modules/.cache/plex
mkdir -p "$tmp"

(cd "$tmp" && npm pack "@ibm/plex-sans@$version" --silent >/dev/null)
tar -xzf "$tmp/ibm-plex-sans-$version.tgz" -C "$tmp"

mkdir -p "$here/web/fonts"
for file in "${files[@]}"; do
	install -m 644 "$tmp/package/fonts/split/woff2/$file" "$here/web/fonts/$file"
done
install -m 644 "$tmp/package/LICENSE.txt" "$here/web/fonts/LICENSE.txt"

git -C "$here" status --short -- web/fonts
