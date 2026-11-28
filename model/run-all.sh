#!/usr/bin/env bash
# Run every one-invariant config against its spec; print one verdict line each:
# the exit code, the invariant, the distinct states, and the action names of the
# shortest trace (or "-" when the invariant holds).
cd "$(dirname "$0")"
# check.sh runs the checker named by EVERYSTATE under the memory ceiling
# EVERYSTATE_MEMORY. 2G is far more than these models need, and it is the ceiling
# the README's verdicts were recorded under.
export EVERYSTATE_MEMORY=${EVERYSTATE_MEMORY:-2G}
for cfg in *-*.cfg; do
  # The spec is the longest leading run of capitalised words that names a .tla file:
  # SecretGrant-RevokedStopsRead.cfg checks SecretGrant.tla, and
  # SecretGrantNoRecheck-RevokedStopsRead.cfg checks it too.
  base=${cfg%.cfg}; spec=${base%%-*}
  while [ ! -f "$spec.tla" ] && [ -n "$spec" ]; do spec=$(printf '%s' "$spec" | sed -E 's/[A-Z][a-z]*$//'); done
  inv=$(sed -n 's/^INVARIANT[S]\{0,1\} *//p' "$cfg" | tr ' ' ',')
  out=$(./check.sh -json -workers 2 -config "$cfg" "$spec.tla" 2>&1); code=$?
  last=$(printf '%s\n' "$out" | tail -1)
  if printf '%s' "$last" | jq -e . >/dev/null 2>&1; then
    # The trace's first entry is the initial state, which has no action; leave it out.
    printf '%s\texit %s\t%s\t%s states\t%s\n' "$cfg" "$code" "$inv" \
      "$(printf '%s' "$last" | jq -r '.distinct // 0')" \
      "$(printf '%s' "$last" | jq -r '[(.trace // [])[] | .action // empty] | join(" -> ") | if . == "" then "-" else . end')"
  else
    printf '%s\texit %s\t%s\t-\t%s\n' "$cfg" "$code" "$inv" "$(printf '%s\n' "$out" | tail -3 | tr '\n' ' ')"
  fi
done
