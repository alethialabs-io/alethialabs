#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Prove the real-container sandbox escape canaries RAN and PASSED — every one of them (#9215).
#
#   bash scripts/ci/assert-sandbox-escape-ran.sh <go-test-json-file> [<sandbox package dir>]
#   bash scripts/ci/assert-sandbox-escape-ran.sh --self-test
#
# WHY A COUNT AND NOT `go test`'s EXIT CODE. A skipped Go test exits 0. The canaries in
# packages/core/sandbox/container_docker_test.go skip unless ALETHIA_SANDBOX_E2E=1 — and for years
# no workflow set it, so a green `go test` there meant "nothing ran". `dockerGate` already FAILS
# (not skips) when the variable is set and docker is missing; this closes the other ways to a
# vacuous green: the variable dropped from the job, a `-run` pattern that matches nothing, a renamed
# test, a new canary with a different gate, a `t.Skip` added inside one test.
#
# WHAT IS EXPECTED IS DERIVED, NOT HARD-CODED. The expected set is every top-level
# `func TestSandboxEscape_*(t *testing.T)` declared in the package's `_test.go` files, read from the
# source at run time. A canary added there is expected here the moment it exists; one deleted stops
# being expected. A hard-coded number would go stale on the next canary and turn red for the wrong
# reason, or (lowered by hand) quietly accept a missing one.
#
# THE VERDICT. Red when: the source declares no canary at all (the derivation is blind); any
# TestSandboxEscape_* test was skipped or failed; or the set that PASSED differs from the set the
# source declares (one never ran, or one ran that the source does not declare — the derivation and
# the run disagree, which is a bug in one of them).

set -euo pipefail

PATTERN='^func (TestSandboxEscape_[A-Za-z0-9_]+)\(t \*testing\.T\)'

# expected_names <dir> — the canary names the package's test files declare, sorted, one per line.
expected_names() {
  local dir=$1
  # `|| true`: no match is an empty set, judged below — not a grep exit that kills the script.
  { grep -hoE "$PATTERN" "$dir"/*_test.go || true; } | sed -E 's/^func ([A-Za-z0-9_]+)\(.*/\1/' | sort -u
}

# results_for <json> <action> — top-level TestSandboxEscape_* tests that ended with <action>.
# Subtests (a `/` in the name) are not counted: the contract is per declared function.
results_for() {
  jq -r --arg a "$2" \
    'select(.Action == $a and (.Test // "" | test("^TestSandboxEscape_[A-Za-z0-9_]+$"))) | .Test' \
    "$1" | sort -u
}

# check <json> <dir> — print the verdict; exit 0 only when every declared canary passed.
check() {
  local json=$1 dir=$2 bad=0
  local expected passed skipped failed
  expected=$(expected_names "$dir")
  passed=$(results_for "$json" pass)
  skipped=$(results_for "$json" skip)
  failed=$(results_for "$json" fail)

  local n_expected n_passed
  n_expected=$(grep -c . <<<"$expected" || true)
  n_passed=$(grep -c . <<<"$passed" || true)
  echo "declared in $dir: $n_expected TestSandboxEscape canaries; passed: $n_passed"

  if [ "$n_expected" -eq 0 ]; then
    echo "::error::no 'func TestSandboxEscape_*(t *testing.T)' found in $dir/*_test.go — the derivation is blind (renamed, moved, or the pattern drifted), so a pass here would mean nothing"
    bad=1
  fi
  if [ -n "$skipped" ]; then
    echo "::error::sandbox escape canaries SKIPPED (a skip is not a pass for a mandated security canary): $(tr '\n' ' ' <<<"$skipped")"
    bad=1
  fi
  if [ -n "$failed" ]; then
    echo "::error::sandbox escape canaries FAILED: $(tr '\n' ' ' <<<"$failed")"
    bad=1
  fi
  local missing extra
  missing=$(comm -23 <(printf '%s\n' "$expected" | sed '/^$/d') <(printf '%s\n' "$passed" | sed '/^$/d'))
  extra=$(comm -13 <(printf '%s\n' "$expected" | sed '/^$/d') <(printf '%s\n' "$passed" | sed '/^$/d'))
  if [ -n "$missing" ]; then
    echo "::error::declared but did not pass (never ran, skipped or failed): $(tr '\n' ' ' <<<"$missing")"
    bad=1
  fi
  if [ -n "$extra" ]; then
    echo "::error::passed but not declared by the source pattern — the derivation and the run disagree: $(tr '\n' ' ' <<<"$extra")"
    bad=1
  fi
  [ "$bad" -eq 0 ] && echo "ok: all $n_expected sandbox escape canaries ran against a real container and passed"
  return "$bad"
}

# self_test — the verdict on fixtures whose right answer is known, both directions. Each case is
# judged by check's EXIT CODE, and a wrong verdict fails this script.
self_test() {
  local tmp fails=0
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' RETURN
  mkdir -p "$tmp/pkg" "$tmp/empty"
  cat >"$tmp/pkg/a_test.go" <<'EOF'
func TestSandboxEscape_One(t *testing.T) {}
func TestSandboxEscape_Two(t *testing.T) {}
func TestOther(t *testing.T) {}
func helperTestSandboxEscape_Nope(t *testing.T) {}
EOF
  echo 'package x' >"$tmp/empty/b_test.go"
  ev() { printf '{"Action":"%s","Package":"p","Test":"%s"}\n' "$1" "$2"; }

  { ev run TestSandboxEscape_One; ev pass TestSandboxEscape_One; ev pass TestSandboxEscape_Two; ev pass TestSandboxEscape_Two/sub; } >"$tmp/all-pass.json"
  { ev pass TestSandboxEscape_One; ev skip TestSandboxEscape_Two; } >"$tmp/one-skip.json"
  { ev pass TestSandboxEscape_One; } >"$tmp/one-missing.json"
  { ev pass TestSandboxEscape_One; ev fail TestSandboxEscape_Two; } >"$tmp/one-fail.json"
  { ev skip TestSandboxEscape_One; ev skip TestSandboxEscape_Two; } >"$tmp/all-skip.json"
  { ev pass TestSandboxEscape_One; ev pass TestSandboxEscape_Two; ev pass TestSandboxEscape_Three; } >"$tmp/extra.json"
  : >"$tmp/nothing.json"

  expect() {
    local want=$1 json=$2 dir=$3 got=0
    check "$tmp/$json" "$tmp/$dir" >/dev/null 2>&1 || got=1
    if [ "$want" = pass ] && [ "$got" -ne 0 ]; then echo "SELF-TEST FAIL: $json/$dir should pass"; fails=1; fi
    if [ "$want" = fail ] && [ "$got" -eq 0 ]; then echo "SELF-TEST FAIL: $json/$dir should fail"; fails=1; fi
  }
  expect pass all-pass.json pkg
  expect fail one-skip.json pkg
  expect fail one-missing.json pkg
  expect fail one-fail.json pkg
  expect fail all-skip.json pkg
  expect fail extra.json pkg
  expect fail nothing.json pkg
  expect fail all-pass.json empty
  [ "$fails" -eq 0 ] && echo "self-test: ok (8 cases)"
  return "$fails"
}

if [ "${1:-}" = --self-test ]; then
  self_test
  exit $?
fi
if [ $# -lt 1 ]; then
  echo "usage: $0 <go-test-json-file> [<sandbox package dir>] | --self-test" >&2
  exit 2
fi
check "$1" "${2:-packages/core/sandbox}"
