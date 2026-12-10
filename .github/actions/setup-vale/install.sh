#!/usr/bin/env bash
# Put Vale on PATH from a release tarball that the actions cache restored, or
# that this script downloads once when the cache missed. The tarball's SHA-256
# is checked before anything is unpacked, on a hit as well as on a miss.
#
# Environment, which action.yml beside this file sets:
#   VALE_VERSION    the release, such as 3.20.0
#   VALE_SHA256     the SHA-256 of vale_<version>_Linux_64-bit.tar.gz
#   VALE_CACHE_DIR  where the cache restores the tarball and saves it from
#   VALE_BIN_DIR    where the binary goes; this directory joins GITHUB_PATH
#
# Issue #389: GitHub's release CDN answered 618 to this download, so a cache
# hit must not reach the network at all.

set -euo pipefail

: "${VALE_VERSION:?}" "${VALE_SHA256:?}" "${VALE_CACHE_DIR:?}" "${VALE_BIN_DIR:?}" "${GITHUB_PATH:?}"

tarball="vale_${VALE_VERSION}_Linux_64-bit.tar.gz"
file="$VALE_CACHE_DIR/$tarball"
url="https://github.com/errata-ai/vale/releases/download/v${VALE_VERSION}/${tarball}"

sha256() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | cut -d' ' -f1
	else
		shasum -a 256 "$1" | cut -d' ' -f1
	fi
}

mkdir -p "$VALE_CACHE_DIR"
if [[ -f $file ]]; then
	echo "vale: $tarball comes from the actions cache, so nothing is downloaded"
else
	echo "vale: $tarball is not in the actions cache, so it is downloaded once from $url"
	if ! curl -fsSL --retry 3 -o "$file" "$url"; then
		rm -f "$file"
		echo "::error::The Vale $VALE_VERSION download failed at $url, so the prose check could not run. This says nothing about the change." >&2
		exit 1
	fi
fi

got=$(sha256 "$file")
if [[ $got != "$VALE_SHA256" ]]; then
	# Removing the file keeps the cache from saving a tarball that failed.
	rm -f "$file"
	echo "::error::$tarball has SHA-256 $got, and .github/actions/setup-vale/action.yml expects $VALE_SHA256. Nothing was unpacked." >&2
	exit 1
fi
echo "vale: SHA-256 $got matches"

mkdir -p "$VALE_BIN_DIR"
tar -xzf "$file" -C "$VALE_BIN_DIR" vale
reported=$("$VALE_BIN_DIR/vale" --version)
if [[ $reported != "vale version $VALE_VERSION" ]]; then
	rm -f "$VALE_BIN_DIR/vale"
	echo "::error::The binary in $tarball reports '$reported', not Vale $VALE_VERSION." >&2
	exit 1
fi
echo "$VALE_BIN_DIR" >>"$GITHUB_PATH"
echo "vale: $reported is on PATH"
