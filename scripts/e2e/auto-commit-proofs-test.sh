#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# auto-commit-proofs-test.sh — the committed proof that a finished nightly run's legs reach the tree
# ONLY when they should (scripts/e2e/auto-commit-proofs.sh + commit-proof.sh's strict mode).
#
# No cloud, no network, no credentials: `gh` is a stub on $PATH that answers the four API paths the
# scripts read from a fixture directory, and each case runs in a throwaway git repository holding
# only the files the scripts use. The rollup is a stub too (PROOF_PR_ROLLUP): the real one reads the
# whole tree, and what is under test here is how its verdict is USED, not the verdict itself. The
# real rollup's pruning rules are pinned by `node scripts/e2e/proof-pr.mjs --self-test`.
#
# Each case names the defect it catches:
#   A  a green leg on an empty cell is committed, with its teardown receipt, and its row records the
#      sha the BUNDLE carries (not the rollup job's checkout)
#   B  re-running for the same run id changes nothing (idempotent)
#   C  a red leg is never committed, even when its ledger row says PASS
#   D  a teardown receipt that is not CLEAN refuses the leg and writes nothing
#   E  a bundle the scrub tripwire flags is refused and writes nothing
#   F  a cancelled run commits nothing
#   G  a run of an unreviewed branch is refused
#   H  a PASS younger than 14 days is not committed again (bounded growth)
#   I  a FAIL row is not committed
#   J  an open proof PR's bundle is carried onto the rebuilt branch, not dropped
#   K  an integrity failure the base did not have undoes everything
#   L  a gate-off/carried leg with no ledger row is "nothing to commit", not an error

# Assertions are single-quoted on purpose (`ok` evals them after the case has run), and RC/OUT/GHOUT/
# SUMMARY are set by run_case for those assertions to read.
# shellcheck disable=SC2016,SC2034
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
src_root="$(cd "$here/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
fail=0
pass=0
ok() { if eval "$2"; then pass=$((pass + 1)); echo "  ok   $1"; else fail=$((fail + 1)); echo "  FAIL $1" >&2; fi; }

command -v zip >/dev/null || { echo "auto-commit-proofs-test: zip is required" >&2; exit 2; }

# ── the gh stub ──
mkdir -p "$work/bin"
cat >"$work/bin/gh" <<'STUB'
#!/usr/bin/env bash
# Answers `gh api <path>` from $GH_FIXTURES; anything else is a test bug.
[ "$1" = "api" ] || { echo "gh stub: unexpected: $*" >&2; exit 9; }
p="${2%%\?*}"
case "$p" in
  repos/*/actions/runs/*/jobs) cat "$GH_FIXTURES/jobs.json" ;;
  repos/*/actions/runs/*/artifacts) cat "$GH_FIXTURES/artifacts.json" ;;
  repos/*/actions/runs/*) cat "$GH_FIXTURES/run.json" ;;
  repos/*/actions/artifacts/*/zip) id="${p#*/artifacts/}"; cat "$GH_FIXTURES/art-${id%/zip}.zip" ;;
  *) echo "gh stub: unknown path $p" >&2; exit 9 ;;
esac
STUB
chmod +x "$work/bin/gh"

# ── the rollup stub: prints the lines in .rollup-errors (if any) as ::error:: and exits 1 ──
rollup_stub='import fs from "node:fs";
let lines = [];
try { lines = fs.readFileSync(".rollup-errors", "utf8").split("\n").filter(Boolean); } catch {}
if (process.argv.includes("--write")) fs.appendFileSync("PROGRAMME.md", "regenerated\n");
for (const l of lines) console.error(`::error::programme-rollup: ${l}`);
process.exit(lines.length > 0 ? 1 : 0);'

seed_bundle="$src_root/demos/proofs/aws/20260930T194843Z"
header='| UTC date | git sha | cloud | dimension | verdict | detail | bundle | issue |
|---|---|---|---|---|---|---|---|'

# new_repo — a throwaway repository with only what the scripts read.
new_repo() {
  local r="$work/repo-$1"
  mkdir -p "$r/scripts/e2e" "$r/demos/proofs"
  cp "$src_root/scripts/e2e/"{commit-proof.sh,auto-commit-proofs.sh,proof-pr.mjs,reaper-result.mjs} "$r/scripts/e2e/"
  cp "$src_root/scripts/"{programme-rollup.mjs,backup-status-result.mjs,post-deploy-smoke-result.mjs,programme-beta-json.mjs} "$r/scripts/"
  cp "$src_root/demos/proofs/"{check-proof-integrity.sh,scrub.sh,ledger-baseline.json} "$r/demos/proofs/"
  printf '%s\n' "$rollup_stub" >"$r/rollup-stub.mjs"
  printf '# ledger\n\n%s\n' "$header" >"$r/demos/proofs/provisioning-e2e-log.md"
  echo "programme" >"$r/PROGRAMME.md"
  git -C "$r" init -q -b dev
  git -C "$r" -c user.name=t -c user.email=t@t add -A
  git -C "$r" -c user.name=t -c user.email=t@t commit -qm base
  echo "$r"
}

# fixtures DIR RUN CONCLUSION BRANCH STARTED — then legs via add_leg.
fixtures() {
  local f="$1"
  mkdir -p "$f"
  jq -n --arg c "$3" --arg b "$4" --arg s "$5" \
    '{path: ".github/workflows/e2e-nightly.yml", conclusion: $c, head_branch: $b,
      head_repository: {full_name: "alethialabs-io/alethialabs"}, run_started_at: $s}' >"$f/run.json"
  echo '{"jobs":[]}' >"$f/jobs.json"
  echo '{"artifacts":[]}' >"$f/artifacts.json"
  printf '%s\n' "$header" >"$f/ledger.md"
}
add_artifact() { # DIR NAME ID ZIPDIR
  jq --arg n "$2" --argjson i "$3" '.artifacts += [{name: $n, id: $i}]' "$1/artifacts.json" >"$1/a.tmp" && mv "$1/a.tmp" "$1/artifacts.json"
  (cd "$4" && zip -qr "$1/art-$3.zip" .)
}
# add_leg DIR RUN CLOUD JOB_CONCLUSION VERDICT DIMENSION TEARDOWN [poison]
add_leg() {
  local f="$1" run="$2" cloud="$3" id
  id=$((RANDOM + 1000))
  jq --arg n "Provision + verify + teardown (real cloud) ($cloud)" --arg c "$4" '.jobs += [{name: $n, conclusion: $c}]' "$f/jobs.json" >"$f/j.tmp" && mv "$f/j.tmp" "$f/jobs.json"
  local b="$f/bundle-$cloud"
  mkdir -p "$b"
  cp "$seed_bundle"/* "$b/"
  rm -f "$b/teardown-verify.json"
  jq --arg t "nightly-${run}-1" --arg p "$cloud" --arg d "$6" \
    '.run_tag = $t | .provider = $p | .dimension = $d | .captured_at = "20261226T031700Z" | .git_sha = "abcdef1"' \
    "$seed_bundle/provision-summary.json" >"$b/provision-summary.json"
  if [ "${8:-}" = "poison" ]; then
    printf -- '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK\n-----END RSA PRIVATE KEY-----\n' >"$b/run.log"
  fi
  add_artifact "$f" "e2e-proof-${cloud}-${run}" "$id" "$b"
  local t="$f/teardown-$cloud"
  mkdir -p "$t"
  jq -n --arg v "$7" '{verdict: $v, reason: "fixture", unverifiable: [], unattributable: []}' >"$t/teardown-verify.json"
  add_artifact "$f" "e2e-teardown-verify-${cloud}-${run}" "$((id + 1))" "$t"
  printf '| 2026-12-26 | 9999999 | %s | %s | **%s** | %s: fixture | `e2e-proof-%s-%s` | — |\n' "$cloud" "$6" "$5" "$cloud" "$cloud" "$run" >>"$f/ledger.md"
}
seal_ledger() { # DIR RUN — the run's ledger artifact
  mkdir -p "$1/ledger-dir"
  cp "$1/ledger.md" "$1/ledger-dir/provisioning-e2e-log.md"
  add_artifact "$1" "provisioning-e2e-log-$2" 7 "$1/ledger-dir"
}

# run_case REPO FIXTURES RUN — sets RC, and OUT (stdout+stderr), GHOUT (GITHUB_OUTPUT), SUMMARY.
run_case() {
  local r="$1"
  : >"$work/ghout"; : >"$work/summary"
  set +e
  OUT="$(cd "$r" && PATH="$work/bin:$PATH" GH_FIXTURES="$2" PROOF_PR_OUT="$work/out-$3" \
    PROOF_PR_ROLLUP=rollup-stub.mjs GITHUB_OUTPUT="$work/ghout" GITHUB_STEP_SUMMARY="$work/summary" \
    CARRY_REF="${CARRY:-}" bash scripts/e2e/auto-commit-proofs.sh "$3" 2>&1)"
  RC=$?
  set -e
  GHOUT="$(cat "$work/ghout")"
  SUMMARY="$(cat "$work/summary")"
}
clean() { [ -z "$(git -C "$1" status --porcelain)" ]; }

echo "auto-commit-proofs-test:"

# A + B
r="$(new_repo A)"; f="$work/fx-A"
fixtures "$f" 101 success dev 2026-12-26T03:17:00Z
add_leg "$f" 101 aws success PASS floor CLEAN
seal_ledger "$f" 101
run_case "$r" "$f" 101
ok "A: exits 0" '[ "$RC" -eq 0 ]'
ok "A: the bundle is committed" '[ -f "$r/demos/proofs/aws/20261226T031700Z/provision-summary.json" ]'
ok "A: with its teardown receipt" '[ "$(jq -r .verdict "$r/demos/proofs/aws/20261226T031700Z/teardown-verify.json")" = CLEAN ]'
ok "A: the row points at the committed path" 'grep -qF "\`demos/proofs/aws/20261226T031700Z\`" "$r/demos/proofs/provisioning-e2e-log.md"'
ok "A: the row records the bundle sha, not the rollup checkout sha" 'grep -qF "| abcdef1 | aws | floor |" "$r/demos/proofs/provisioning-e2e-log.md"'
ok "A: PROGRAMME.md is regenerated" 'grep -q regenerated "$r/PROGRAMME.md"'
ok "A: changed=true" '[[ "$GHOUT" == *changed=true* ]]'
ok "A: the PR body names the run and #2896" 'grep -q "Refs #2896" "$work/out-101/pr-body.md" && grep -q "/runs/101" "$work/out-101/pr-body.md"'
git -C "$r" -c user.name=t -c user.email=t@t add -A && git -C "$r" -c user.name=t -c user.email=t@t commit -qm A
run_case "$r" "$f" 101
ok "B: a re-run exits 0" '[ "$RC" -eq 0 ]'
ok "B: ...says already committed" '[[ "$SUMMARY" == *"already committed"* ]]'
ok "B: ...changes nothing" 'clean "$r" && [[ "$GHOUT" == *changed=false* ]]'

# C
r="$(new_repo C)"; f="$work/fx-C"
fixtures "$f" 102 failure dev 2026-12-26T03:17:00Z
add_leg "$f" 102 aws failure PASS floor CLEAN
seal_ledger "$f" 102
run_case "$r" "$f" 102
ok "C: a red leg is not committed" '[ "$RC" -eq 0 ] && clean "$r" && [[ "$SUMMARY" == *"concluded \`failure\`"* ]]'

# D
r="$(new_repo D)"; f="$work/fx-D"
fixtures "$f" 103 success dev 2026-12-26T03:17:00Z
add_leg "$f" 103 aws success PASS floor RESIDUAL
seal_ledger "$f" 103
run_case "$r" "$f" 103
ok "D: a non-CLEAN teardown is refused" '[[ "$SUMMARY" == *"**refused**"*"not CLEAN"* ]]'
ok "D: ...and nothing is written" 'clean "$r" && [[ "$GHOUT" == *changed=false* ]]'

# E
r="$(new_repo E)"; f="$work/fx-E"
fixtures "$f" 104 success dev 2026-12-26T03:17:00Z
add_leg "$f" 104 aws success PASS floor CLEAN poison
seal_ledger "$f" 104
run_case "$r" "$f" 104
ok "E: a bundle the scrub tripwire flags is refused" '[[ "$SUMMARY" == *"**refused**"*"scrub tripwire"* ]]'
ok "E: ...and nothing is written" 'clean "$r"'

# F
r="$(new_repo F)"; f="$work/fx-F"
fixtures "$f" 105 cancelled dev 2026-12-26T03:17:00Z
add_leg "$f" 105 aws success PASS floor CLEAN
seal_ledger "$f" 105
run_case "$r" "$f" 105
ok "F: a cancelled run commits nothing" '[ "$RC" -eq 0 ] && clean "$r" && [[ "$SUMMARY" == *cancelled* ]]'

# G
r="$(new_repo G)"; f="$work/fx-G"
fixtures "$f" 106 success feat/x 2026-12-26T03:17:00Z
add_leg "$f" 106 aws success PASS floor CLEAN
seal_ledger "$f" 106
run_case "$r" "$f" 106
ok "G: an unreviewed branch is refused" '[ "$RC" -eq 1 ] && clean "$r" && [[ "$SUMMARY" == *"only dev and main"* ]]'

# H — the tree already holds a 3-day-old PASS for aws/floor.
r="$(new_repo H)"; f="$work/fx-H"
mkdir -p "$r/demos/proofs/aws/20261223T031700Z"
jq '.captured_at = "20261223T031700Z" | .git_sha = "1234567" | .run_tag = "nightly-1-1"' "$seed_bundle/provision-summary.json" >"$r/demos/proofs/aws/20261223T031700Z/provision-summary.json"
printf '| 2026-12-23 | 1234567 | aws | floor | **PASS** | x | `demos/proofs/aws/20261223T031700Z` | — |\n' >>"$r/demos/proofs/provisioning-e2e-log.md"
git -C "$r" -c user.name=t -c user.email=t@t add -A && git -C "$r" -c user.name=t -c user.email=t@t commit -qm H
fixtures "$f" 107 success dev 2026-12-26T03:17:00Z
add_leg "$f" 107 aws success PASS floor CLEAN
seal_ledger "$f" 107
run_case "$r" "$f" 107
ok "H: a PASS younger than 14 days is not committed again" '[ "$RC" -eq 0 ] && clean "$r" && [[ "$SUMMARY" == *"not needed"* ]]'

# I
r="$(new_repo I)"; f="$work/fx-I"
fixtures "$f" 108 success dev 2026-12-26T03:17:00Z
add_leg "$f" 108 aws success FAIL floor CLEAN
seal_ledger "$f" 108
run_case "$r" "$f" 108
ok "I: a FAIL row is not committed" '[ "$RC" -eq 0 ] && clean "$r" && [[ "$SUMMARY" == *"says FAIL"* ]]'

# J — the open PR branch holds run 101's aws proof; run 109 is a hetzner leg.
r="$(new_repo J)"
git -C "$r" checkout -qb chore/e2e-proof-commit
f="$work/fx-J1"; fixtures "$f" 101 success dev 2026-12-26T03:17:00Z
add_leg "$f" 101 aws success PASS floor CLEAN; seal_ledger "$f" 101
run_case "$r" "$f" 101
git -C "$r" -c user.name=t -c user.email=t@t add -A && git -C "$r" -c user.name=t -c user.email=t@t commit -qm pr
git -C "$r" checkout -q dev
f="$work/fx-J2"; fixtures "$f" 109 success dev 2026-12-27T03:17:00Z
add_leg "$f" 109 hetzner success PASS floor CLEAN; seal_ledger "$f" 109
CARRY=chore/e2e-proof-commit run_case "$r" "$f" 109
ok "J: the new leg is committed" '[ -d "$r/demos/proofs/hetzner/20261226T031700Z" ]'
ok "J: the open PR's bundle is carried" '[ -f "$r/demos/proofs/aws/20261226T031700Z/provision-summary.json" ] && grep -qF "demos/proofs/aws/20261226T031700Z" "$r/demos/proofs/provisioning-e2e-log.md"'
ok "J: ...exactly once" '[ "$(grep -cF "demos/proofs/aws/20261226T031700Z" "$r/demos/proofs/provisioning-e2e-log.md")" -eq 1 ]'
ok "J: the body lists both" 'grep -q "carried" "$work/out-109/pr-body.md" && grep -q "hetzner" "$work/out-109/pr-body.md"'

# K
r="$(new_repo K)"; f="$work/fx-K"
fixtures "$f" 110 success dev 2026-12-26T03:17:00Z
add_leg "$f" 110 aws success PASS floor CLEAN
seal_ledger "$f" 110
# The stub reports an error only once the new row is in the ledger — "a failure this change added".
printf 'import fs from "node:fs";\nconst bad = fs.readFileSync("demos/proofs/provisioning-e2e-log.md","utf8").includes("20261226T031700Z");\nif (bad) console.error("::error::programme-rollup: injected");\nprocess.exit(bad ? 1 : 0);\n' >"$r/rollup-stub.mjs"
git -C "$r" -c user.name=t -c user.email=t@t add -A && git -C "$r" -c user.name=t -c user.email=t@t commit -qm K
run_case "$r" "$f" 110
ok "K: a new integrity failure refuses the run" '[ "$RC" -eq 1 ] && [[ "$SUMMARY" == *injected* ]]'
ok "K: ...and undoes everything" 'clean "$r"'

# L
r="$(new_repo L)"; f="$work/fx-L"
fixtures "$f" 111 success dev 2026-12-26T03:17:00Z
jq '.jobs += [{name: "Provision + verify + teardown (real cloud) (gcp)", conclusion: "success"}]' "$f/jobs.json" >"$f/j" && mv "$f/j" "$f/jobs.json"
seal_ledger "$f" 111
run_case "$r" "$f" 111
ok "L: a leg with no row is nothing to commit" '[ "$RC" -eq 0 ] && clean "$r" && [[ "$SUMMARY" == *"nothing to commit"* ]]'

echo "auto-commit-proofs-test: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
