#!/usr/bin/env bash
# Waits for an artifact of this workflow run to appear, then downloads it (#534). The two long-lived jobs of
# measure-sealed.yml start at the same time and hand each other data through artifacts, so neither can assume the other's
# artifact exists when it starts. It fails with a sentence that names the artifact when the deadline passes.
#   usage: wait-artifact.sh NAME DIR MINUTES JOB
# It reads GITHUB_REPOSITORY and GITHUB_RUN_ID, and GH_TOKEN for gh. The token of a run holds `actions: read`, which lets
# it list and download the artifacts of this repository, and nothing else.
set -euo pipefail
name=${1:?an artifact name}
dir=${2:?a folder to download into}
minutes=${3:?how many minutes to wait}
who=${4:?the name of the job that publishes it}
gh_bin=${GH:-gh}
nap=${NAP:-15}
deadline=$((SECONDS + minutes * 60))
while :; do
  count=$("$gh_bin" api "repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/artifacts?name=${name}" --jq '[.artifacts[] | select(.expired == false and .size_in_bytes > 0)] | length' 2>/dev/null || echo 0)
  if [ "${count:-0}" -gt 0 ]; then break; fi
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "::error::the ${who} job published no artifact named ${name} within ${minutes} minutes"
    exit 1
  fi
  sleep "$nap"
done
mkdir -p "$dir"
"$gh_bin" run download "$GITHUB_RUN_ID" --repo "$GITHUB_REPOSITORY" -n "$name" -D "$dir"
