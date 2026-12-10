#!/usr/bin/env bash
# Put age, age-keygen and age-plugin-batchpass on PATH from a release archive
# that the actions cache restored, or that this script downloads once when the
# cache missed. The archive's SHA-256 is checked before anything is unpacked,
# on a hit as well as on a miss.
#
# Environment, which action.yml beside this file sets:
#   AGE_VERSION    the release, such as 1.4.0
#   AGE_PLATFORM   linux-amd64 or darwin-arm64
#   AGE_SHA256     the SHA-256 of age-v<version>-<platform>.tar.gz
#   AGE_CACHE_DIR  where the cache restores the archive and saves it from
#   AGE_BIN_DIR    where the binaries go; this directory joins GITHUB_PATH

set -euo pipefail

: "${AGE_VERSION:?}" "${AGE_PLATFORM:?}" "${AGE_SHA256:?}" "${AGE_CACHE_DIR:?}" "${AGE_BIN_DIR:?}" "${GITHUB_PATH:?}"

archive="age-v${AGE_VERSION}-${AGE_PLATFORM}.tar.gz"
file="$AGE_CACHE_DIR/$archive"
url="https://github.com/FiloSottile/age/releases/download/v${AGE_VERSION}/${archive}"

sha256() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | cut -d' ' -f1
	else
		shasum -a 256 "$1" | cut -d' ' -f1
	fi
}

mkdir -p "$AGE_CACHE_DIR"
if [[ -f $file ]]; then
	echo "age: $archive comes from the actions cache, so nothing is downloaded"
else
	echo "age: $archive is not in the actions cache, so it is downloaded once from $url"
	if ! curl -fsSL --retry 3 -o "$file" "$url"; then
		rm -f "$file"
		echo "::error::The age $AGE_VERSION download failed at $url, so the secret age suites could not run. This says nothing about the change." >&2
		exit 1
	fi
fi

got=$(sha256 "$file")
if [[ $got != "$AGE_SHA256" ]]; then
	# Removing the file keeps the cache from saving an archive that failed.
	rm -f "$file"
	echo "::error::$archive has SHA-256 $got, and .github/actions/setup-age/action.yml expects $AGE_SHA256. Nothing was unpacked." >&2
	exit 1
fi
echo "age: SHA-256 $got matches"

mkdir -p "$AGE_BIN_DIR"
tar -xzf "$file" -C "$AGE_BIN_DIR" --strip-components=1 age/age age/age-keygen age/age-plugin-batchpass
reported=$("$AGE_BIN_DIR/age" --version)
if [[ $reported != "v$AGE_VERSION" && $reported != "$AGE_VERSION" ]]; then
	rm -f "$AGE_BIN_DIR/age"
	echo "::error::The age in $archive reports '$reported', not v$AGE_VERSION." >&2
	exit 1
fi
echo "$AGE_BIN_DIR" >>"$GITHUB_PATH"
echo "age: $reported, age-keygen and age-plugin-batchpass are on PATH"
