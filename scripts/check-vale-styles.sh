#!/usr/bin/env bash
# Fails when a style that .vale.ini applies is missing from the vendored copy,
# before vale reports every document as a missing style. No check downloads a
# rule: .vale.ini declares no package, and the styles are in .github/vale/styles.
#
# Usage: scripts/check-vale-styles.sh [STYLES_DIR]
# Exit:  0 every style is there with a rule file in it, 1 one is missing or empty.

set -uo pipefail

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
styles=${1:-$here/.github/vale/styles}
config=$here/.vale.ini

# The styles this repository lints with, read from the line vale reads.
styles_in_use() {
	local line
	line=$(grep -E '^[[:space:]]*BasedOnStyles[[:space:]]*=' "$config" | head -n 1) || return 0
	# macOS tr reads \012, and writes a literal n for \n. sed keeps the lines that tr -d would eat.
	printf '%s\n' "${line#*=}" | tr ',' '\012' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | while IFS= read -r style; do
		[[ -n $style ]] && printf '%s\n' "$style"
	done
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

if ((${#missing[@]} > 0)); then
	{
		echo "prose: the vendored Vale styles are incomplete, so every file would report a missing style:"
		printf '  %s\n' "${missing[@]}"
		echo "Refresh them on a machine with network, then commit .github/vale/styles:"
		echo "  scripts/vendor-vale-styles.sh"
	} >&2
	exit 1
fi

printf 'prose: %d styles and %d rule files in %s\n' "$named" "$rules" "${styles#"$here"/}"
