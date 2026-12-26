#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Commit a nightly leg's proof: the scrubbed bundle INTO the tree, and its ledger row rewritten to
# point at that committed path.
#
# WHY THIS EXISTS. The rollup ends with `appended provisioning-e2e ledger rows — upload for a
# maintainer to commit`, and the row it writes references the ARTIFACT name
# (`e2e-proof-<cloud>-<run>`). An artifact expires. PROGRAMME.md only counts a cell proven when the
# ledger's surviving claim is PASS *and* its bundle is a committed path that EXISTS — which is
# exactly the rule every 2026-07-22 row was retracted for breaking. Doing this by hand, once per
# cell, twenty-four times, is how a row keeps that artifact reference and silently proves nothing.
#
# Usage: scripts/e2e/commit-proof.sh <run_id> <cloud>
#
# .github/workflows/e2e-proof-pr.yml now runs this (strict, below) for every
# green leg of a finished nightly, through scripts/e2e/auto-commit-proofs.sh. By hand it is for a
# leg the bot refused or skipped — a red leg, an integrity override, a run of a feature branch.
#
# A `templates` row (#4113) additionally splits the bundle's templates-summary.json into ONE proof
# directory PER STARTER TEMPLATE — demos/proofs/templates/{apps,chart,ai}/<stamp>/ — each holding that
# template's own verdict, commit and Applications, beside a copy of the run's provision-summary.json
# and VERDICT.txt and a pointer to the full run bundle. A template is filed only when its OWN verdict
# is PASS: a template the run proved is evidence even on a run a later phase failed, and one it did
# not prove is never filed as if it had been.
#
# Run it once PER CLOUD of a multi-cloud nightly: each call commits that leg's bundle, carries its
# post-teardown verification receipt into it when the run has one, and appends that leg's row.
#
# STRICT MODE (`ALETHIA_PROOF_STRICT=1`) is what .github/workflows/e2e-proof-pr.yml runs, with no
# human reading the output before the PR queues. Every soft path above becomes a refusal, and every
# check runs BEFORE anything is written:
#   - the row's verdict must be PASS and the bundle's `outcome` must be `success`;
#   - the bundle must not be quarantined, must hold only regular files, and must weigh under
#     ALETHIA_PROOF_MAX_KB (default 2048 — the largest committed bundle is ~1 MB);
#   - demos/proofs/scrub.sh's tripwire (`assert_grep_clean`) must pass over it;
#   - the post-teardown receipt must exist and say CLEAN — the manual path only reports it;
#   - ALETHIA_ACCEPT_UNMEASURED is refused: an override is a human's call, never a bot's.
#
# IN BOTH MODES the row's `git sha` is the one the bundle says the run executed. The rollup job takes
# `git rev-parse HEAD` on its own checkout, so a merge landing between leg and rollup puts a commit
# in the row that the run never executed, and programme-rollup.mjs then fails on it (#2718).
#
# It is deliberately NOT idempotent-by-guessing: every ambiguity (no bundle carrying this run's
# run_tag, more than one, no row naming this leg's artifact, more than one, a bundle or row already
# in the tree) is a hard error, because each one means the run did not have the shape this script
# assumes and a silent choice would put a wrong claim in the ledger.
set -euo pipefail

run_id="${1:?usage: commit-proof.sh <run_id> <cloud>}"
cloud="${2:?usage: commit-proof.sh <run_id> <cloud>}"
repo="${ALETHIA_REPO:-alethialabs-io/alethialabs}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ledger="$root/demos/proofs/provisioning-e2e-log.md"
dest="$root/demos/proofs/$cloud"

command -v gh >/dev/null || { echo "commit-proof: gh is required" >&2; exit 2; }
command -v jq >/dev/null || { echo "commit-proof: jq is required" >&2; exit 2; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

art_json="$(gh api "repos/$repo/actions/runs/$run_id/artifacts" --paginate)"
id_for() { printf '%s' "$art_json" | jq -r --arg n "$1" '.artifacts[] | select(.name==$n) | .id' | head -1; }

proof_id="$(id_for "e2e-proof-${cloud}-${run_id}")"
ledger_id="$(id_for "provisioning-e2e-log-${run_id}")"
teardown_id="$(id_for "e2e-teardown-verify-${cloud}-${run_id}")"
[ -n "$proof_id" ]  || { echo "commit-proof: no artifact e2e-proof-${cloud}-${run_id} on run $run_id" >&2; exit 1; }
[ -n "$ledger_id" ] || { echo "commit-proof: no artifact provisioning-e2e-log-${run_id} on run $run_id" >&2; exit 1; }

gh api "repos/$repo/actions/artifacts/$proof_id/zip"  > "$tmp/proof.zip"
gh api "repos/$repo/actions/artifacts/$ledger_id/zip" > "$tmp/ledger.zip"
unzip -oq "$tmp/proof.zip"  -d "$tmp/proof"
unzip -oq "$tmp/ledger.zip" -d "$tmp/ledger"

# ── WHICH BUNDLE IS THIS RUN'S. Asked of the PAYLOAD (`run_tag`), never of where a path says it is —
#    the same contract e2e-nightly.yml's `Resolve this run's proof bundle` step and nightly-rollup.sh
#    discover on (#1613).
#
#    The artifact has had TWO layouts, and this script must read both:
#      - before #4766 (2026-09-18) the upload named the tracked provider DIRECTORY, so the artifact
#        held `<stamp>/…` subdirectories — this run's bundle plus every historical one in the checkout;
#      - since #4766 it names this run's bundle directory itself, so upload-artifact roots the zip AT
#        it: the bundle's files sit at the top level and the `<stamp>` directory name is gone.
#    The old loop here only knew the first layout. On the second it globbed zero subdirectories,
#    bash left the pattern literal, and `*` was counted as the one new bundle — every nightly after
#    #4766 went unrecorded because the ledger-row check below happened to refuse first.
#
#    On the flat layout the stamp is recovered from the bundle's own `captured_at`, which
#    capture-proof.sh writes from the SAME variable it names the directory with.
run_tag_prefix="nightly-${run_id}-"
candidates=()
[ -f "$tmp/proof/provision-summary.json" ] && candidates+=("$tmp/proof")
for d in "$tmp/proof"/*/; do
  [ -f "${d}provision-summary.json" ] && candidates+=("${d%/}")
done
mine=()
for d in "${candidates[@]}"; do
  case "$(jq -r '.run_tag // empty' "$d/provision-summary.json" 2>/dev/null)" in
    "$run_tag_prefix"*) mine+=("$d") ;;
  esac
done
[ "${#mine[@]}" -eq 1 ] || {
  echo "commit-proof: expected exactly ONE bundle in e2e-proof-${cloud}-${run_id} carrying run_tag ${run_tag_prefix}<attempt>, found ${#mine[@]}" >&2
  echo "  (none = the leg captured nothing publishable — a CAPTURE-ABORTED marker, or a gate-off; more than one = the run_tag is not unique and picking one would be a guess)" >&2
  exit 1
}
src="${mine[0]}"
if [ "$src" = "$tmp/proof" ]; then
  stamp="$(jq -r '.captured_at // empty' "$src/provision-summary.json")"
else
  stamp="$(basename "$src")"
fi
[[ "$stamp" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || {
  echo "commit-proof: bundle stamp '${stamp}' is not a UTC stamp (YYYYMMDDTHHMMSSZ) — refusing to invent a directory name" >&2
  exit 1
}
mkdir -p "$dest"
[ ! -e "$dest/$stamp" ] || {
  echo "commit-proof: demos/proofs/$cloud/$stamp already exists — this proof is already committed" >&2
  exit 1
}

# ── WHICH LEDGER ROW IS THIS LEG'S. A multi-cloud nightly appends one row PER LEG to the one ledger
#    file, so "exactly one added row" (the old rule) refused every run with more than one cloud —
#    and recording a second cloud from the same run would see the first cloud's rewritten row as a
#    change too. The row is instead selected by the one thing that identifies it: its bundle column
#    names THIS leg's artifact. Exactly one, or refuse.
artifact_ref="\`e2e-proof-${cloud}-${run_id}\`"
mapfile -t added < <(grep -F -- "$artifact_ref" "$tmp/ledger/provisioning-e2e-log.md" || true)
[ "${#added[@]}" -eq 1 ] || {
  echo "commit-proof: expected exactly ONE ledger row naming ${artifact_ref} in provisioning-e2e-log-${run_id}, found ${#added[@]}" >&2
  printf '  %s\n' "${added[@]:-}" >&2
  exit 1
}
row="${added[0]}"
row_cloud="$(printf '%s' "$row" | awk -F'|' '{gsub(/^[ \t]+|[ \t]+$/, "", $4); print $4}')"
[ "$row_cloud" = "$cloud" ] || {
  echo "commit-proof: the row naming ${artifact_ref} is for cloud '${row_cloud}', not '${cloud}' — refusing:" >&2
  echo "  $row" >&2; exit 1
}
if grep -qF -- "$row" "$ledger"; then
  echo "commit-proof: that exact row is already in the ledger — refusing to append it twice" >&2
  exit 1
fi

# The rewrite this whole script exists for.
committed_ref="\`demos/proofs/${cloud}/${stamp}\`"
# (The row was SELECTED by containing the artifact reference, so it always has one to rewrite.)
row="${row//$artifact_ref/$committed_ref}"

# The row's sha becomes the commit the bundle says the run executed (see the header). Only a real
# short sha replaces it; `unknown` or an empty field leaves the row as written.
bundle_sha="$(jq -r '.git_sha // empty' "$src/provision-summary.json")"
row_sha="$(printf '%s' "$row" | awk -F'|' '{gsub(/^[ \t]+|[ \t]+$/, "", $3); print $3}')"
if [[ "$bundle_sha" =~ ^[0-9a-f]{7,40}$ ]] && [[ "$row_sha" != "$bundle_sha"* ]] && [[ "$bundle_sha" != "$row_sha"* ]]; then
  echo "commit-proof: the row names ${row_sha}, but the bundle says the run executed ${bundle_sha} — recording ${bundle_sha}" >&2
  row="$(printf '%s' "$row" | awk -F'|' -v s=" ${bundle_sha} " 'BEGIN { OFS = "|" } { $3 = s; print }')"
fi

# ── STRICT MODE: the checks a human would otherwise make by reading this script's output. ──
strict="${ALETHIA_PROOF_STRICT:-}"
refuse() { echo "commit-proof: REFUSED (strict): $*" >&2; exit 1; }
if [ -n "$strict" ]; then
  verdict="$(printf '%s' "$row" | awk -F'|' '{v = $6; gsub(/[* \t]/, "", v); print v}')"
  [ "$verdict" = "PASS" ] || refuse "the ledger row's verdict is '${verdict}', not PASS — only a green leg is committed automatically"
  outcome="$(jq -r '.outcome // empty' "$src/provision-summary.json")"
  [ "$outcome" = "success" ] || refuse "the bundle's outcome is '${outcome:-absent}', not success"
  [ "$(jq -r '.quarantined // false' "$src/provision-summary.json")" != "true" ] || refuse "the bundle is QUARANTINED by the scrub tripwire at capture"
  [ -z "${ALETHIA_ACCEPT_UNMEASURED:-}" ] || refuse "ALETHIA_ACCEPT_UNMEASURED is set; an integrity override is a human's decision"
  odd="$(find "$src" ! -type f ! -type d | head -5)"
  [ -z "$odd" ] || refuse "the bundle holds something that is not a regular file: ${odd//$'\n'/, }"
  max_kb="${ALETHIA_PROOF_MAX_KB:-2048}"
  kb="$(du -sk "$src" | awk '{print $1}')"
  [ "$kb" -le "$max_kb" ] || refuse "the bundle weighs ${kb} KB, over the ${max_kb} KB bound"
  # shellcheck source=/dev/null
  source "$root/demos/proofs/scrub.sh"
  declare -F assert_grep_clean >/dev/null || refuse "demos/proofs/scrub.sh defines no assert_grep_clean — the tripwire cannot run"
  assert_grep_clean "$src" >&2 || refuse "the scrub tripwire flagged the bundle (keys above); rotate anything real, then commit by hand"
fi

# ── INTEGRITY GATE (#3281). The ledger row and the committed path are what PROGRAMME.md counts,
#    and neither looks inside the bundle. A hetzner/addons run that drove 22 Applications to
#    Healthy+Synced shipped a bundle recording `argocd_assert_outcome: unmeasured`, and the cell
#    went green on a job-log line that expires. So the claim is checked HERE, at the moment the
#    bundle is used to make one — never at capture time, where refusing would destroy the evidence
#    of a failing run.
#
#    The dimension comes from the ROW being appended (column 5), not from a guess: the row is the
#    thing making the claim, so it is the thing that must be judged.
dimension="$(printf '%s' "$row" | awk -F'|' '{gsub(/^[ \t]+|[ \t]+$/, "", $5); print $5}')"
[ -n "$dimension" ] || {
  echo "commit-proof: could not read the dimension out of the ledger row — refusing to promote a claim I cannot judge:" >&2
  echo "  $row" >&2; exit 1
}
integrity_reason=""
if ! integrity_out="$(bash "$root/demos/proofs/check-proof-integrity.sh" "$src" --dimension "$dimension" 2>&1)"; then
  if [ -z "${ALETHIA_ACCEPT_UNMEASURED:-}" ]; then
    echo "$integrity_out" >&2
    echo "commit-proof: REFUSING to commit demos/proofs/$cloud/$stamp as a '$dimension' proof." >&2
    exit 1
  fi
  # The override is not a way to make the problem quiet. It goes in the ledger's notes column, so
  # the row says what it rests on and a later reader can find the run that DOES carry the counts.
  integrity_reason="$ALETHIA_ACCEPT_UNMEASURED"
  echo "commit-proof: integrity check overridden — recording the reason in the row:" >&2
  echo "  $integrity_reason" >&2
else
  echo "commit-proof: $integrity_out"
fi

if [ -n "$integrity_reason" ]; then
  # Replace the trailing notes cell (`| — |`) rather than appending a column, so the table shape
  # is unchanged. A row that already carries a note is left alone rather than silently overwritten.
  case "$row" in
    *"| — |") row="${row%| — |}| ⚠️ argocd counts unmeasured: ${integrity_reason} |" ;;
    *) echo "commit-proof: the row already carries a note; not overwriting it. Add the override reason by hand:" >&2
       echo "  $integrity_reason" >&2 ;;
  esac
fi

# ── TEARDOWN EVIDENCE. The post-teardown verification receipt (#4398) is a SEPARATE artifact, and
#    like every artifact it expires in 30 days. Carried verbatim into the bundle it becomes the only
#    durable record of whether this run left anything behind. On the manual path it is not a gate on
#    the row — the row claims provisioning, and a measured leak is filed by the rollup as its own
#    issue — so a missing or non-CLEAN receipt is REPORTED, never hidden and never refused. In strict
#    mode nobody reads that report before the PR queues, so anything but CLEAN refuses.
#    Fetched here, BEFORE anything is written, so a strict refusal leaves the tree as it was.
teardown_json=""
if [ -n "$teardown_id" ]; then
  gh api "repos/$repo/actions/artifacts/$teardown_id/zip" > "$tmp/teardown.zip"
  unzip -oq "$tmp/teardown.zip" -d "$tmp/teardown"
  if [ -f "$tmp/teardown/teardown-verify.json" ]; then teardown_json="$tmp/teardown/teardown-verify.json"; fi
fi
if [ -n "$strict" ]; then
  [ -n "$teardown_json" ] || refuse "no teardown-verify.json in e2e-teardown-verify-${cloud}-${run_id} — teardown is not verified"
  td_verdict="$(jq -r '.verdict // empty' "$teardown_json")"
  [ "$td_verdict" = "CLEAN" ] || refuse "teardown-verify says '${td_verdict:-nothing}', not CLEAN: $(jq -r '.reason // ""' "$teardown_json")"
fi

# ── STARTER TEMPLATES (#4113): decide every per-template directory BEFORE writing anything, so a
#    refusal leaves the tree exactly as it was. ──
templates_root="$root/demos/proofs/templates"
templates_pass=()
if [ "$dimension" = "templates" ]; then
  tsum="$src/templates-summary.json"
  [ -f "$tsum" ] || {
    echo "commit-proof: a templates row, but the bundle carries no templates-summary.json — nothing to file per template" >&2
    exit 1
  }
  for t in apps chart ai; do
    v="$(jq -r --arg t "$t" '[.templates[]? | select(.template == $t)][0].verdict // "ABSENT"' "$tsum")"
    if [ "$v" = "PASS" ]; then
      [ ! -e "$templates_root/$t/$stamp" ] || {
        echo "commit-proof: demos/proofs/templates/$t/$stamp already exists — refusing to overwrite a committed template proof" >&2
        exit 1
      }
      templates_pass+=("$t")
    else
      echo "commit-proof: template '$t' is $v in this run — NOT filed under demos/proofs/templates/$t/" >&2
    fi
  done
fi

mkdir -p "$dest/$stamp"
cp -R "$src"/. "$dest/$stamp"/

for t in "${templates_pass[@]+"${templates_pass[@]}"}"; do
  tdir="$templates_root/$t/$stamp"
  mkdir -p "$tdir"
  jq --arg t "$t" --arg run "demos/proofs/${cloud}/${stamp}" \
    '{issue, provider, cluster, run_bundle: $run, run_verdict: .verdict}
     + ([.templates[] | select(.template == $t)][0])' \
    "$src/templates-summary.json" >"$tdir/template-summary.json"
  cp "$src/provision-summary.json" "$tdir/provision-summary.json"
  [ -f "$src/VERDICT.txt" ] && cp "$src/VERDICT.txt" "$tdir/VERDICT.txt"
  printf 'The full run bundle this template proof was split from: demos/proofs/%s/%s\n' "$cloud" "$stamp" >"$tdir/RUN-BUNDLE.txt"
  echo "commit-proof: filed demos/proofs/templates/$t/$stamp ($(jq -r '"\(.commit[0:12]) · \(.applications | length) Application(s)"' "$tdir/template-summary.json"))"
done

if [ -n "$teardown_json" ]; then
  cp "$teardown_json" "$dest/$stamp/teardown-verify.json"
  echo "commit-proof: teardown-verify: $(jq -r '"\(.verdict) — \(.reason); unverifiable=\(.unverifiable|length) unattributable=\(.unattributable|join(",") | if .=="" then "none" else . end)"' "$dest/$stamp/teardown-verify.json")"
elif [ -n "$teardown_id" ]; then
  echo "commit-proof: WARNING: e2e-teardown-verify-${cloud}-${run_id} holds no teardown-verify.json — teardown is NOT verified for this bundle" >&2
else
  echo "commit-proof: WARNING: no e2e-teardown-verify-${cloud}-${run_id} artifact — teardown is NOT verified for this bundle" >&2
fi

printf '%s\n' "$row" >> "$ledger"

echo "commit-proof: committed demos/proofs/$cloud/$stamp and appended its row."
echo "  next: pnpm gen:programme && open a PR into dev"
