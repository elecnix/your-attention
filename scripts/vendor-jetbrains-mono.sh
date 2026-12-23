#!/usr/bin/env bash
# Fetches the page's code font into web/fonts: JetBrains Mono at its ExtraLight
# weight, cut by character range from the file JetBrains releases. Run it on a
# machine with network and uv, then commit what changed. It writes the files
# listed here over the ones of the same name, and touches no other file.
#
# JetBrains ships one file of 93 KB for the weight. The cut lets a page load the
# Latin file alone, and leaves the ligatures out, so -> and != stay as typed. The
# license reserves no font name, so the cut files may keep this one. The release,
# its checksums and the tools are pinned, so a run writes the same bytes again.
# web/fonts/JetBrainsMono-SUBSETS.txt records all of it, and web/style.css
# repeats the ranges, which test/unit/fonts.test.ts compares.
#
# Usage: scripts/vendor-jetbrains-mono.sh
# Exit:  0 the files and their license were written, not 0 when a step failed.

set -euo pipefail

version=2.304
zip_sha=6f6376c6ed2960ea8a963cd7387ec9d76e3f629125bc33d1fdcd7eb7012f7bbf
font_sha=e7964fc553a794d00167f168dc174fdd19b083c30ad213bfc2e6a95876912a44
fonttools=4.69.1
brotli=1.2.1
source=fonts/webfonts/JetBrainsMono-ExtraLight.woff2
subsets=(
	"Latin U+0020-007E, U+00A0-00FF, U+0131, U+0152-0153, U+2013-2014, U+2018-201A, U+201C-201E, U+2020-2022, U+2026, U+2039-203A, U+20AC, U+2122, U+2212"
	"Symbols U+2010-2012, U+2015-2017, U+2030-2038, U+203C-205E, U+2190-2211, U+2213-23FF, U+2500-27BF, U+FFFD"
	"Rare U+2001, U+200B, U+201B, U+201F, U+2024, U+2070-209F, U+2100-2121, U+2123-218F, U+2400-24FF, U+27C0-2BFF, U+E0A0-E0D7, U+FE62, U+FEFF, U+FF5B, U+FF5D, U+1D538-1D56B"
	"LatinExt U+0100-0130, U+0132-0151, U+0154-036F, U+1E00-1EFF, U+20A0-20AB, U+20AD-20CF, U+FB01-FB02"
	"CyrillicGreek U+0370-052F, U+1F00-1FFF"
)

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
out=$here/web/fonts
# The download goes in npm's own ignored folder, where the next run writes over it.
tmp=$here/node_modules/.cache/jetbrains-mono
mkdir -p "$tmp" "$out"

url=https://github.com/JetBrains/JetBrainsMono/releases/download/v$version/JetBrainsMono-$version.zip
curl -fsSL -o "$tmp/font.zip" "$url"
echo "$zip_sha  $tmp/font.zip" | shasum -a 256 -c - >&2
unzip -oq "$tmp/font.zip" "$source" OFL.txt -d "$tmp"
echo "$font_sha  $tmp/$source" | shasum -a 256 -c - >&2

{
	echo "The JetBrainsMono-ExtraLight-*.woff2 files in this folder are subsets of JetBrains Mono, not the original files."
	echo "scripts/vendor-jetbrains-mono.sh cut them by character range, without the font's OpenType features, ligatures included."
	echo
	echo "Source:  $url"
	echo "File:    $source"
	echo "SHA-256: $font_sha"
	echo "Tools:   fonttools $fonttools, brotli $brotli"
	echo "License: JetBrainsMono-LICENSE.txt"
	echo
} >"$tmp/SUBSETS.txt"

for subset in "${subsets[@]}"; do
	name=${subset%% *}
	range=${subset#* }
	uv run --no-project --quiet --with "fonttools==$fonttools" --with "brotli==$brotli" pyftsubset "$tmp/$source" \
		--unicodes="${range// /}" --layout-features='' --flavor=woff2 --output-file="$tmp/$name.woff2"
	install -m 644 "$tmp/$name.woff2" "$out/JetBrainsMono-ExtraLight-$name.woff2"
	echo "JetBrainsMono-ExtraLight-$name.woff2: $range" >>"$tmp/SUBSETS.txt"
done
install -m 644 "$tmp/SUBSETS.txt" "$out/JetBrainsMono-SUBSETS.txt"
install -m 644 "$tmp/OFL.txt" "$out/JetBrainsMono-LICENSE.txt"

git -C "$here" status --short -- web/fonts
