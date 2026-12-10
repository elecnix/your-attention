#!/usr/bin/env bash
# Lint the repository's documents with its prose rules. The vale job of
# prose.yml and the pre-pr task both run this script, so a pass on one
# predicts a pass on the other.
#
# Usage: scripts/check-prose-docs.sh [--github]
#   --github  print each alert as a GitHub workflow command, which the run
#             shows as an annotation on the line it names
# Exit: vale's own, 0 with no error-level alert and non-zero otherwise.
#
# Warnings are advice. Reporting them all passes GitHub's limit on
# annotations, so this reports errors only.

set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
args=(--no-global --config "$root/.vale.ini" --minAlertLevel=error)
case ${1-} in
'') ;;
--github) args+=("--output=$root/.github/vale/github-annotations.tmpl") ;;
*)
	echo "usage: $0 [--github]" >&2
	exit 2
	;;
esac

cd "$root"
# CLAUDE.md is a symlink to AGENTS.md, so the same text is read once.
exec vale "${args[@]}" README.md AGENTS.md PRINCIPLES.md SPEC.md
