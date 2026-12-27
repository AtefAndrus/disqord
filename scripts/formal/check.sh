#!/usr/bin/env bash
# Checks the models in formal/ with TLC, then makes the transitions it found with the real code.
# Needs Java 11 or later. Set JOBS to change how many checks run at once.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
version=1.7.4
sha256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88

# Model, configuration, what TLC must report ("pass", or the property that the removed guard keeps),
# and the script with its arguments that takes the state graph.
checks=(
  "CronRuns CronOverlap pass"
  "CronRuns CronOverlapCode pass cronRuns.ts repeating"
  "CronRuns CronPanel pass cronRuns.ts repeating"
  "CronRuns CronOnce pass cronRuns.ts once"
  "CronRuns CronMutConsume RunsOnce"
  "CronRuns CronMutRunning OneAtATime"
  "CronRuns CronMutVersion PostsOnlyCurrent"
)

if (( $# )); then
  if [[ $# != 2 || ! $1 =~ ^(0|[1-9][0-9]*)$ || ! $2 =~ ^[1-9][0-9]*$ ]] ||
    (( $1 >= $2 || $2 > ${#checks[@]} )); then
    echo "usage: check.sh [zero-based-index job-count]" >&2
    exit 2
  fi
  # GitHub supplies the index and count from the same matrix, so new cases also get one owner.
  assigned=()
  for ((i = $1; i < ${#checks[@]}; i += $2)); do
    assigned+=("${checks[i]}")
  done
  checks=("${assigned[@]}")
fi

command -v java >/dev/null || { echo "java is not on PATH" >&2; exit 1; }
cache="${XDG_CACHE_HOME:-$HOME/.cache}/disqord"
jar="$cache/tla2tools-$version.jar"
verified() { [ "$(sha256sum <"$1" | cut -d' ' -f1)" = "$sha256" ]; }
if [ ! -f "$jar" ] || ! verified "$jar"; then
  mkdir -p "$cache"
  partial=$(mktemp "$cache/.tla2tools-XXXXXX")
  curl -fsSL --proto '=https' --max-time 300 -o "$partial" \
    "https://github.com/tlaplus/tlaplus/releases/download/v$version/tla2tools.jar"
  verified "$partial" || { echo "tla2tools.jar does not have the pinned SHA-256" >&2; rm -f "$partial"; exit 1; }
  mv -f "$partial" "$jar"
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp "$root"/formal/* "$work"/

run() {
  local model=$1 config=$2 expected=$3 replay=${4:-} status=0 dump=()
  shift $(($# < 4 ? $# : 4))
  local out="$work/$config.out"
  [ -z "$replay" ] || dump=(-dump "dot,actionlabels" "$work/$config")
  # TLC unpacks its standard modules into the temporary directory and deletes them at its end, so
  # checks that share one can lose a module while they parse.
  mkdir "$work/tmp-$config"
  (cd "$work" && java -XX:+UseSerialGC -Djava.io.tmpdir="$work/tmp-$config" -cp "$jar" tlc2.TLC -config "$config.cfg" -workers 2 -deadlock \
    -metadir "$work/meta-$config" "${dump[@]}" "$model.tla") >"$out" 2>&1 || status=$?
  # TLC exits 12 for a violated invariant and 13 for a violated action property; anything else is a failure of its own.
  if [ "$expected" != pass ]; then
    if [[ $status =~ ^1[23]$ ]] && grep -qE "^Error: (Invariant|Action property) $expected is violated" "$out"; then
      echo "ok   $config: $expected is violated, as it must be without the guard"
      return
    fi
  elif [ "$status" -eq 0 ] && grep -q '^Model checking completed. No error has been found.' "$out"; then
    local counts initial
    counts=$(sed -nE 's/^([0-9]+) states generated, ([0-9]+) distinct states found, 0 states left.*/\1 \2/p' "$out")
    initial=$(sed -nE 's/^Finished computing initial states: ([0-9]+) distinct.*/\1/p' "$out")
    echo "ok   $config: ${counts% *} states generated, ${counts#* } distinct"
    if [ -z "$replay" ]; then return; fi
    # The counts show that the graph was read whole.
    if (cd "$root" && bun "scripts/formal/$replay" "$work/$config.dot" "$@") >"$out" 2>&1 &&
      grep -q "made $((${counts% *} - initial)) transitions between ${counts#* } states" "$out"; then
      echo "ok   $config: $(tail -n1 "$out")"
      return
    fi
  fi
  echo "FAIL $config (expected $expected, TLC exited $status)"
  tail -n 60 "$out"
  return 1
}

failed=0
running=0
for check in "${checks[@]}"; do
  if [ "$running" -ge "${JOBS:-3}" ]; then
    wait -n || failed=1
    running=$((running - 1))
  fi
  read -ra arguments <<<"$check"
  run "${arguments[@]}" &
  running=$((running + 1))
done
while [ "$running" -gt 0 ]; do
  wait -n || failed=1
  running=$((running - 1))
done
exit "$failed"
