#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# auto-commit-proofs.sh — bring a finished e2e-nightly run's GREEN legs into the tree, ready for
# .github/workflows/e2e-proof-pr.yml to open (or update) its one PR into dev.
#
# WHY. B4 ("a full-bar proof per cloud") and every PROVEN cell count only bundles COMMITTED under
# demos/proofs/<cloud>/. The nightly uploads each bundle as a 30-day artifact and stops there;
# committing it was scripts/e2e/commit-proof.sh by hand. Nobody ran it from 2026-10-01 to
# 2026-12-26, and three green full bars came within days of expiring (PR #10052 saved them by hand).
#
# WHAT IT DOES, per leg of the run, and nothing is written for a leg until every check has passed:
#   1. the run itself: e2e-nightly.yml, this repository, branch dev or main, not cancelled;
#   2. the leg's job concluded `success` (a red or cancelled leg is never committed);
#   3. the run's ledger artifact holds exactly one row for the leg, and it says PASS (a gate-off or
#      CARRIED leg has no row: it ran nothing, so there is nothing to commit);
#   4. the leg is not already in the tree (re-running for the same run id changes nothing);
#   5. scripts/e2e/proof-pr.mjs `decide`: the bundle changes what the ledger can claim (the cell has
#      no PASS, or its PASS is at least MAX_AGE_DAYS old — that file says why 14);
#   6. scripts/e2e/commit-proof.sh with ALETHIA_PROOF_STRICT=1: integrity, the scrub tripwire, a
#      CLEAN teardown receipt, size and file-type bounds. Its refusal reason goes to the job summary.
# Then, if anything was committed: the ledger-baseline records the new rows made stale are dropped,
# PROGRAMME.md is regenerated, and programme-rollup.mjs must report no integrity failure that the
# base did not already have — otherwise every change is undone and the run says why.
#
# CARRY-FORWARD. The PR branch is rebuilt from dev on every update, so a proof committed by an
# earlier run whose PR has not merged yet would be dropped. With CARRY_REF naming that branch (already
# fetched), its rows that dev lacks — and the bundles they name — are carried onto this tree first.
#
# Usage: auto-commit-proofs.sh <run_id>
# Env:   PROOF_PR_OUT (required) directory for pr-body.md · CARRY_REF (optional) · ALETHIA_REPO
#        GITHUB_STEP_SUMMARY / GITHUB_OUTPUT (set by Actions; optional elsewhere)
#        PROOF_PR_ROLLUP — the rollup script, relative to the root (default scripts/programme-rollup.mjs;
#        scripts/e2e/auto-commit-proofs-test.sh points it at a stub, the real one needs the whole tree)
# Exit:  0 = done (whether or not anything was committed) · 1 = refused as a whole · 2 = usage
set -euo pipefail

run_id="${1:?usage: auto-commit-proofs.sh <run_id>}"
[[ "$run_id" =~ ^[0-9]+$ ]] || { echo "auto-commit-proofs: run id '$run_id' is not a number" >&2; exit 2; }
out="${PROOF_PR_OUT:?PROOF_PR_OUT must name a directory outside the tree}"
repo="${ALETHIA_REPO:-alethialabs-io/alethialabs}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ledger_rel="demos/proofs/provisioning-e2e-log.md"
ledger="$root/$ledger_rel"
rollup="${PROOF_PR_ROLLUP:-scripts/programme-rollup.mjs}"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
mkdir -p "$out"

for bin in gh jq node git unzip; do
  command -v "$bin" >/dev/null || { echo "auto-commit-proofs: $bin is required" >&2; exit 2; }
done

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

lines=()           # one markdown table row per leg, for the summary and the PR body
cells=()           # cloud/dimension of every row added to the ledger (new or carried)
committed=0
carried=0
add() { lines+=("| $1 | $2 | $3 | $4 |"); }

write_summary() {
  {
    echo "### E2E proof PR — run [$run_id](https://github.com/$repo/actions/runs/$run_id)"
    echo
    if [ "$#" -gt 0 ]; then echo "$1"; echo; fi
    if [ "${#lines[@]}" -gt 0 ]; then
      echo "| cloud | dimension | result | why |"
      echo "|---|---|---|---|"
      printf '%s\n' "${lines[@]}"
    fi
  } >>"$summary"
}
output() { [ -n "${GITHUB_OUTPUT:-}" ] && echo "$1" >>"$GITHUB_OUTPUT"; return 0; }
refuse_run() { write_summary "**Refused:** $1"; echo "auto-commit-proofs: REFUSED: $1" >&2; output "changed=false"; exit 1; }
skip_run() { write_summary "Nothing to commit: $1"; echo "auto-commit-proofs: $1"; output "changed=false"; exit 0; }

# ── 1. The run. ──
run_json="$(gh api "repos/$repo/actions/runs/$run_id")"
wf_path="$(jq -r '.path // ""' <<<"$run_json")"
conclusion="$(jq -r '.conclusion // ""' <<<"$run_json")"
branch="$(jq -r '.head_branch // ""' <<<"$run_json")"
head_repo="$(jq -r '.head_repository.full_name // ""' <<<"$run_json")"
started="$(jq -r '.run_started_at // .created_at // ""' <<<"$run_json")"
[ "${wf_path%%@*}" = ".github/workflows/e2e-nightly.yml" ] || refuse_run "run $run_id is \`${wf_path:-?}\`, not e2e-nightly.yml"
[ "$head_repo" = "$repo" ] || refuse_run "run $run_id ran code from \`${head_repo:-?}\`, not $repo"
case "$branch" in
  dev | main) ;;
  *) refuse_run "run $run_id ran branch \`${branch:-?}\`; only dev and main are reviewed code" ;;
esac
case "$conclusion" in
  success | failure) ;;
  *) skip_run "run $run_id concluded \`${conclusion:-in progress}\`; a cancelled or unfinished run's legs are never committed" ;;
esac

# The integrity failures the base already has, so the check after the change can ask only "did THIS
# change add one". Line numbers in them are stable: the ledger is append-only.
# rollup_errors FILE — the rollup's `::error::` lines, sorted. Exit 0 or 1 is a verdict (1 = integrity
# failures, which are what is being compared); any other exit is a crash, and a crash prints no
# `::error::` line, so it is returned as a failure rather than read as "no errors".
rollup_errors() {
  local rc=0
  (cd "$root" && node "$rollup" >/dev/null 2>"$tmp/rollup.err") || rc=$?
  grep '^::error::' "$tmp/rollup.err" | sort -u >"$1" || true
  [ "$rc" -le 1 ]
}
base_errors="$tmp/base-errors.txt"
rollup_errors "$base_errors" || refuse_run "\`$rollup\` crashed on the base tree, so no change can be judged against it: $(tail -3 "$tmp/rollup.err")"

# ── Carry forward the open PR's proofs. ──
if [ -n "${CARRY_REF:-}" ] && git -C "$root" rev-parse --verify -q "${CARRY_REF}^{commit}" >/dev/null; then
  if git -C "$root" show "${CARRY_REF}:${ledger_rel}" >"$tmp/carry-ledger.md" 2>/dev/null; then
    while IFS= read -r line; do
      case "$line" in "| "*) ;; *) continue ;; esac
      grep -qxF -- "$line" "$ledger" && continue
      bundle="$(awk -F'|' '{b = $8; gsub(/[ \t`]/, "", b); print b}' <<<"$line")"
      [[ "$bundle" =~ ^demos/proofs/[a-z]+/[0-9]{8}T[0-9]{6}Z$ ]] || continue
      git -C "$root" cat-file -e "${CARRY_REF}:${bundle}" 2>/dev/null || continue
      [ -e "$root/$bundle" ] || git -C "$root" checkout -q "$CARRY_REF" -- "$bundle"
      stamp="${bundle##*/}"
      for t in apps chart ai; do
        tdir="demos/proofs/templates/$t/$stamp"
        if [ ! -e "$root/$tdir" ] && git -C "$root" cat-file -e "${CARRY_REF}:${tdir}" 2>/dev/null; then
          git -C "$root" checkout -q "$CARRY_REF" -- "$tdir"
        fi
      done
      printf '%s\n' "$line" >>"$ledger"
      c="$(awk -F'|' '{gsub(/^[ \t]+|[ \t]+$/, "", $4); print $4}' <<<"$line")"
      d="$(awk -F'|' '{gsub(/^[ \t]+|[ \t]+$/, "", $5); print $5}' <<<"$line")"
      cells+=("$c/$d")
      carried=$((carried + 1))
      add "$c" "$d" "carried" "\`$bundle\`, from the open proof PR"
    done <"$tmp/carry-ledger.md"
  fi
fi

# ── 2/3. The legs, and the run's ledger artifact. ──
jobs_json="$(gh api "repos/$repo/actions/runs/$run_id/jobs?filter=latest&per_page=100" --paginate | jq -s '{jobs: (map(.jobs) | add // [])}')"
mapfile -t legs < <(jq -r '.jobs[]
  | select(.name | test("^Provision \\+ verify \\+ teardown \\(real cloud\\) \\([a-z0-9-]+\\)$"))
  | [(.name | capture("\\((?<c>[a-z0-9-]+)\\)$").c), (.conclusion // "unfinished")] | @tsv' <<<"$jobs_json")
[ "${#legs[@]}" -gt 0 ] || skip_run "run $run_id has no provision legs"

art_json="$(gh api "repos/$repo/actions/runs/$run_id/artifacts" --paginate)"
ledger_id="$(jq -r --arg n "provisioning-e2e-log-${run_id}" '.artifacts[] | select(.name == $n) | .id' <<<"$art_json" | head -1)"
run_ledger="$tmp/run-ledger/provisioning-e2e-log.md"
if [ -n "$ledger_id" ]; then
  gh api "repos/$repo/actions/artifacts/$ledger_id/zip" >"$tmp/run-ledger.zip"
  unzip -oq "$tmp/run-ledger.zip" -d "$tmp/run-ledger"
fi

for leg in "${legs[@]}"; do
  cloud="${leg%%$'\t'*}"
  job_conclusion="${leg#*$'\t'}"
  if [ "$job_conclusion" != "success" ]; then
    add "$cloud" "—" "not committed" "the leg's job concluded \`$job_conclusion\`"
    continue
  fi
  if [ ! -f "$run_ledger" ]; then
    add "$cloud" "—" "not committed" "the run has no \`provisioning-e2e-log-${run_id}\` artifact"
    continue
  fi
  mapfile -t rows < <(grep -F -- "\`e2e-proof-${cloud}-${run_id}\`" "$run_ledger" || true)
  if [ "${#rows[@]}" -eq 0 ]; then
    add "$cloud" "—" "nothing to commit" "no ledger row: the leg was gated off or carried, so it ran nothing"
    continue
  fi
  if [ "${#rows[@]}" -gt 1 ]; then
    add "$cloud" "—" "**refused**" "${#rows[@]} ledger rows name this leg's artifact; picking one would be a guess"
    continue
  fi
  dimension="$(awk -F'|' '{gsub(/^[ \t]+|[ \t]+$/, "", $5); print $5}' <<<"${rows[0]}")"
  verdict="$(awk -F'|' '{v = $6; gsub(/[* \t]/, "", v); print v}' <<<"${rows[0]}")"
  if [ "$verdict" != "PASS" ]; then
    add "$cloud" "$dimension" "not committed" "the ledger row says $verdict"
    continue
  fi
  # ── 4. Already in the tree (on dev, or carried from the open PR)? Asked of the payload. ──
  already=""
  for s in "$root/demos/proofs/$cloud"/*/provision-summary.json; do
    [ -f "$s" ] || continue
    case "$(jq -r '.run_tag // empty' "$s" 2>/dev/null)" in
      "nightly-${run_id}-"*) already="${s%/provision-summary.json}"; break ;;
    esac
  done
  if [ -n "$already" ]; then
    add "$cloud" "$dimension" "already committed" "\`${already#"$root"/}\`"
    continue
  fi
  # ── 5. Does this bundle change what the ledger can claim? ──
  decision="$(cd "$root" && node scripts/e2e/proof-pr.mjs decide --cloud "$cloud" --dimension "$dimension" --run-at "$started")"
  reason="${decision#*$'\t'}"
  if [ "${decision%%$'\t'*}" != "commit" ]; then
    add "$cloud" "$dimension" "not needed" "$reason"
    continue
  fi
  # ── 6. Commit it, strictly. ──
  if ALETHIA_PROOF_STRICT=1 ALETHIA_REPO="$repo" bash "$root/scripts/e2e/commit-proof.sh" "$run_id" "$cloud" >"$tmp/cp.out" 2>"$tmp/cp.err"; then
    cat "$tmp/cp.out"
    dir="$(sed -n 's/^commit-proof: committed \(demos\/proofs\/[^ ]*\) and appended its row\.$/\1/p' "$tmp/cp.out")"
    add "$cloud" "$dimension" "**committed**" "\`${dir}\` — $reason"
    cells+=("$cloud/$dimension")
    committed=$((committed + 1))
  else
    cat "$tmp/cp.err" >&2
    why="$(grep -E 'REFUSED|refusing|REFUSING|expected exactly|already' "$tmp/cp.err" | tail -1 | sed 's/^commit-proof: //; s/|/\\|/g')"
    add "$cloud" "$dimension" "**refused**" "${why:-commit-proof.sh failed; see the job log}"
  fi
done

if [ "$committed" -eq 0 ]; then
  # Carried rows alone are not a reason to touch the PR: its branch already holds them.
  git -C "$root" checkout -q -- . && git -C "$root" clean -fdq -- demos/proofs
  write_summary "No new bundle from this run."
  output "changed=false"
  exit 0
fi

# ── The rollup's view of the result. ──
cells_csv="$(IFS=,; echo "${cells[*]}")"
(cd "$root" && node scripts/e2e/proof-pr.mjs prune-baseline --cells "$cells_csv") | sed 's/^/auto-commit-proofs: baseline /'
(cd "$root" && node "$rollup" --write >/dev/null 2>&1) || true
after_errors="$tmp/after-errors.txt"
if ! rollup_errors "$after_errors"; then
  echo "::error::\`$rollup\` crashed on the changed tree: $(tail -3 "$tmp/rollup.err")" >>"$after_errors"
fi
new_errors="$(comm -13 "$base_errors" "$after_errors")"
if [ -n "$new_errors" ]; then
  git -C "$root" checkout -q -- . && git -C "$root" clean -fdq -- demos/proofs
  printf '%s\n' "$new_errors" >&2
  refuse_run "programme-rollup.mjs reports integrity failures the base does not have, so nothing is committed:
\`\`\`
${new_errors}
\`\`\`"
fi

carried_note=""
[ "$carried" -gt 0 ] && carried_note=", $carried carried from the open proof PR"
write_summary "**$committed bundle(s) committed**${carried_note}. PROGRAMME.md regenerated."
{
  echo "Opened by \`.github/workflows/e2e-proof-pr.yml\` after a finished e2e-nightly run. Each bundle below passed \`check-proof-integrity.sh\`, the \`scrub.sh\` tripwire and a CLEAN teardown receipt (\`scripts/e2e/commit-proof.sh\` in strict mode), and its leg's job concluded \`success\`."
  echo
  echo "Latest run: [$run_id](https://github.com/$repo/actions/runs/$run_id) (\`$branch\`)."
  echo
  echo "| cloud | dimension | result | why |"
  echo "|---|---|---|---|"
  printf '%s\n' "${lines[@]}"
  echo
  echo "A leg is committed only when it changes what the ledger can claim: its cell has no PASS, or the PASS is at least 14 days old (\`scripts/e2e/proof-pr.mjs\` says why). \`demos/proofs/ledger-baseline.json\` records the new rows superseded are dropped, and \`node scripts/programme-rollup.mjs\` reports no new integrity failure."
  echo
  echo "Refs #2896"
} >"$out/pr-body.md"
output "changed=true"
output "committed=$committed"
