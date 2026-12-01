#!/usr/bin/env bash
# Fails when a style that .vale.ini applies is missing from the vendored copy,
# before vale reports every document as a missing style. No check downloads a
# rule: .vale.ini declares no package, and the styles are in .github/vale/styles.
#
# It also fails when the ai-tells rules carry no upstream MIT notice, or one that
# names another release. The license of tbhb/vale-ai-tells asks that its notice
# travel with every copy, and its release zip holds no LICENSE, so the notice
# comes from the LICENSE of the pinned tag's source archive.
#
# Usage: scripts/check-vale-styles.sh [STYLES_DIR [NOTICE]]
# Exit:  0 every style is there with a rule file in it, and the notice names the
#        release the styles came from, 1 one is missing, empty or unreadable.

set -uo pipefail

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
styles=${1:-$here/.github/vale/styles}
notice=${2:-$here/.github/vale/LICENSE-ai-tells}
config=$here/.vale.ini
pin=$here/.github/vale/packages.ini

# The styles this repository lints with, read from the line vale reads.
styles_in_use() {
	local line
	line=$(grep -E '^[[:space:]]*BasedOnStyles[[:space:]]*=' "$config" | head -n 1) || return 0
	# macOS tr reads \012, and writes a literal n for \n. sed keeps the lines that tr -d would eat.
	printf '%s\n' "${line#*=}" | tr ',' '\012' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | while IFS= read -r style; do
		[[ -n $style ]] && printf '%s\n' "$style"
	done
}

# The ai-tells release the vendoring pins, as v1.34.0, read from the URL vale sync would fetch.
pinned_version() {
	local url
	url=$(grep -oE 'releases/download/v[0-9]+\.[0-9]+\.[0-9]+/ai-tells\.zip' "$pin" 2>/dev/null | head -n 1) || return 0
	printf '%s\n' "${url#*download/}" | cut -d/ -f1
}

missing=()
named=0
rules=0
while IFS= read -r style; do
	[[ -n $style ]] || continue
	named=$((named + 1))
	dir=$styles/$style
	shopt -s nullglob
	files=("$dir"/*.yml "$dir"/*.yaml)
	shopt -u nullglob
	if [[ ! -d $dir ]]; then
		missing+=("$dir is missing")
	elif ((${#files[@]} == 0)); then
		missing+=("$dir holds no rule file")
	else
		rules=$((rules + ${#files[@]}))
	fi
done < <(styles_in_use)

if ((named == 0)); then
	echo "prose: .vale.ini applies no style, so the prose check would pass every file" >&2
	exit 1
fi

# The notice that has to travel with the copy, and the release it must name.
notice_missing=()
version=$(pinned_version)
if [[ -z $version ]]; then
	notice_missing+=("${pin#"$here"/} names no ai-tells release for the notice to name")
elif [[ ! -f $notice ]]; then
	notice_missing+=("$notice is missing")
else
	grep -qE '^Copyright \(c\) [0-9]{4}' "$notice" ||
		notice_missing+=("$notice holds no upstream copyright line")
	grep -qxF 'Permission is hereby granted, free of charge, to any person obtaining a copy' "$notice" ||
		notice_missing+=("$notice holds no permission grant")
	grep -qF 'tbhb/vale-ai-tells' "$notice" ||
		notice_missing+=("$notice does not name tbhb/vale-ai-tells as its source")
	grep -qF "$version" "$notice" ||
		notice_missing+=("$notice does not name $version, the release the styles came from")
fi

failed=0
if ((${#missing[@]} > 0)); then
	{
		echo "prose: the vendored Vale styles are incomplete, so every file would report a missing style:"
		printf '  %s\n' "${missing[@]}"
		echo "Refresh them on a machine with network, then commit .github/vale/styles:"
		echo "  scripts/vendor-vale-styles.sh"
	} >&2
	failed=1
fi

if ((${#notice_missing[@]} > 0)); then
	{
		echo "prose: the vendored ai-tells rules carry no MIT notice that names their release, so the copy breaks the license:"
		printf '  %s\n' "${notice_missing[@]}"
		echo "Fetch the notice on a machine with network, then commit .github/vale/LICENSE-ai-tells:"
		echo "  scripts/vendor-vale-styles.sh"
	} >&2
	failed=1
fi

((failed == 0)) || exit 1

printf 'prose: %d styles and %d rule files in %s\n' "$named" "$rules" "${styles#"$here"/}"
printf 'prose: the ai-tells MIT notice names %s in %s\n' "$version" "${notice#"$here"/}"
