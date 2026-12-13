#!/bin/sh
# Runs one command in /workspace as the unprivileged user `ci`, inside a git repository. The runner checks the source out
# without .git, and some unit tests read the commit and the tracked files. The commit made here is a stand-in: its hash
# is not the pushed one.
set -eu
cd /workspace
# Ownership first: git refuses a folder that belongs to another user.
chown -R ci:ci /workspace
as_ci() { runuser -u ci -- env HOME=/home/ci "$@"; }
if ! as_ci git rev-parse -q --verify HEAD >/dev/null 2>&1; then
  as_ci git init -q
  as_ci git add -A
  as_ci git -c user.name=ci -c user.email=ci@localhost commit -qm 'CI checkout'
fi
# tini as a subreaper takes the command's orphans and reaps them.
exec tini -s -- runuser -u ci -- env HOME=/home/ci "$@"
