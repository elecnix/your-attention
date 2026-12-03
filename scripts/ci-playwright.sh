#!/usr/bin/env bash
# Install Chromium and the system libraries its tests need, taking both from a cache when one is there.
#
# The browser job has fifteen minutes, and `npx playwright install --with-deps chromium` spent thirteen of them on the
# Ubuntu mirror in run 47172452541 (18:36:19 to 18:49:39), which left a minute and a half to test. The .deb set and the
# browser download are kept in actions/cache, keyed on a prefix plus the run id, so a restore takes the newest set: a hit
# runs `dpkg -i` with no network at all, and a miss pays the mirror once for the set rather than once for every run.
#
# A miss tries the package index the image already carries, and refreshes it only when that fails. Each phase prints how
# long it took, so a slow mirror shows in the log as the phase it belongs to.
set -uo pipefail

DEBS=${PLAYWRIGHT_DEBS:-$HOME/.cache/playwright-debs}
APT=(-o Acquire::http::Timeout=15 -o Acquire::https::Timeout=15 -o Acquire::Retries=1)

phase() { printf 'ci-playwright: %s in %ss\n' "$1" "$(( $(date +%s) - $2 ))"; }

mkdir -p "$DEBS" "$HOME/.cache/ms-playwright"

# The packages Playwright asks for, read from its own dry run so a new Playwright version needs no edit here.
deps_of() {
  npx playwright install-deps chromium --dry-run 2>/dev/null |
    awk '/^Missing system dependencies/{on=1; next} /^  /{if(on){sub(/^  /,""); printf "%s ", $0}; next} {on=0}'
}

# dpkg over a set of .deb files, and the archive's own repair when a package needs one the set left out.
install_debs() {
  sudo dpkg -i "$1"/*.deb >/dev/null 2>&1 && return 0
  sudo apt-get -y "${APT[@]}" -f install >/dev/null 2>&1
}

started=$(date +%s)
# A set counts only when the run that fetched it installed it: the stamp is what keeps a download that failed halfway
# from being restored as if it were whole.
if [ -f "$DEBS/.complete" ] && compgen -G "$DEBS/*.deb" >/dev/null; then
  install_debs "$DEBS"
  phase "system libraries from the cache" "$started"
else
  rm -f "$DEBS"/*.deb "$DEBS/.complete"
  # apt writes its own `partial/` and `lock` as root, which a tar run by the runner user cannot read, and one such file
  # fails the whole cache save. The download lands in a staging directory outside the cached paths for that reason.
  STAGE=$(mktemp -d)
  deps=$(deps_of)
  if [ -n "$deps" ]; then
    # shellcheck disable=SC2086 # the list is what apt takes, split on the spaces awk wrote
    fetch=$(date +%s)
    # The fetch lands in the staging directory, and the stamp below is what decides whether a set is one to restore.
    if ! sudo apt-get install -y --no-install-recommends "${APT[@]}" -o "Dir::Cache::archives=$STAGE/" --download-only $deps >/dev/null 2>&1; then
      phase "package index from the image (refused, refreshing)" "$fetch"
      fetch=$(date +%s)
      sudo apt-get update "${APT[@]}" >/dev/null
      phase "apt-get update" "$fetch"
      fetch=$(date +%s)
      # shellcheck disable=SC2086
      sudo apt-get install -y --no-install-recommends "${APT[@]}" -o "Dir::Cache::archives=$STAGE/" --download-only $deps >/dev/null
    fi
    phase "package download" "$fetch"
    install=$(date +%s)
    if install_debs "$STAGE"; then
      # Only a set this run installed goes into the cache, and only then does the stamp say a later run may use it.
      cp "$STAGE"/*.deb "$DEBS"/ && touch "$DEBS/.complete"
    fi
    rm -rf "$STAGE"
    phase "system libraries installed" "$install"
  else
    # A dry run that lists nothing to install, or a Playwright that cannot list: let it decide. Its own install keeps the
    # set only when it says it finished, so a fetch the mirror stopped halfway never reads as one to restore.
    if npx playwright install-deps chromium && cp /var/cache/apt/archives/*.deb "$DEBS"/ 2>/dev/null; then
      touch "$DEBS/.complete"
    fi
    phase "system libraries installed by Playwright" "$started"
  fi
fi

# The browser download the cache also keeps, so a hit fetches nothing here either.
started=$(date +%s)
npx playwright install chromium
phase "chromium present" "$started"
