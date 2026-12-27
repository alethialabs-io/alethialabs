#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# nightly-rollup.sh — derive the per-cloud verdict for one E2E-nightly run, scored on the clouds
# the catalog offers (scripts/e2e/lib/offered-clouds.sh). PURE: no network, no gh, no token.
# Proofs directory + the run's job list in; step-summary table, per-leg verdicts, issue titles and
# issue bodies out. Every `gh issue create|edit|close` stays in e2e-nightly.yml, driven
# by what this writes. That seam is the point: all the CONTENT is testable offline, and only the
# API calls — which have no logic left in them — stay untested.
#
# WHY THIS EXISTS (#1613). Run 30341785056 provisioned aws for real and failed at `tofu plan`. The
# rollup reported it as `SKIP — gate off, no secret/var wired`, filed the red under the cloudless
# title "e2e nightly: job RED", refreshed the coverage issue to claim aws needed a var it already
# has, and appended NO ledger row. One cause under all four: every leg's state was derived from a
# hardcoded artifact DIRECTORY PATH (`proofs/e2e-proof-<p>-<run_id>/…`), and that path did not
# exist — actions/download-artifact had extracted to the root of `proofs`. Absence of a file was
# read as "this cloud was never enabled", which is the one conclusion it cannot support.
#
# So discovery here never looks at a path. It reads every provision-summary.json under the proofs
# tree and keys on the bundle's OWN `.provider`, accepting it only when `.run_tag` names THIS run
# (the tree also carries checked-in history — the aws artifact held a bundle from six days earlier).
# Gate-off legs write an explicit `outcome: skipped` summary using that same contract — but so does
# a leg that DIED before the harness, so `outcome` alone can never grant SKIP: see gate_off_bundle()
# below, which classifies on which emitter wrote the bundle and defaults to FAIL (#1922). Existence gets
# a SECOND, INDEPENDENT source from the run's jobs API only as a fail-closed fallback: a matrix job
# with no current-run success/failure/skip summary is FAIL, never an inferred SKIP.
#
# Usage:
#   nightly-rollup.sh                 # derive (reads the env below, writes OUT_DIR)
#   nightly-rollup.sh --self-test     # run the offline fixtures; no network, no token
#
# Env:
#   RUN_ID        (required) the workflow run id — scopes which bundles count as this run's.
#   RUN_ATTEMPT   the workflow run attempt. Required for the teardown-verification axis (#4398):
#                 a receipt is accepted only when its run_tag names THIS run AND THIS attempt, so
#                 a re-run cannot be answered by the previous attempt's receipt. Unset ⇒ the axis
#                 reports UNMEASURED for every leg, loudly.
#   PROOFS_DIR    (default `proofs`) root of the downloaded artifacts. Layout-agnostic. It also
#                 holds the post-teardown verification receipts (`teardown-verify.json`, #4398),
#                 downloaded from their own per-leg artifacts into the same tree.
#   JOBS_JSON     path to the run's `actions/runs/<id>/jobs` payload. Absent/unreadable ⇒ the
#                 existence cross-check degrades to summary-presence, LOUDLY (::warning::).
#   OUT_DIR       (default `$RUNNER_TEMP` or a temp dir) where the rendered artifacts land.
#   MATRIX_RESULT the `needs.provision.result` aggregate.
#   RUN_URL       link used in the issue bodies.
#   IMAGER_LEAK_MIN_AGE_HOURS (default 12) — how old an `hcloud-upload-image-*` server must be,
#                 at the moment the hetzner receipt was measured, before it is reported as a LEAK
#                 rather than a possibly in-flight image build. See imager_leak_rows.
#   CATALOG       (default packages/core/catalog/catalog.json beside this script) — the source of
#                 the SCORED clouds: provisionable and `available` (#6959). Missing, unreadable, or
#                 offering nothing ⇒ REFUSED: exit 2, an ::error::, and no state.env. Set only by
#                 the self-test; the workflow never passes it.
#   E2E_DIMENSION one of resolve-dimension.sh's DIMENSIONS (`--dimensions` prints them; plus the
#                 legacy `byo`, an alias of `gitops`) — which dimension this run proved. Every
#                 one is dispatchable; only `floor` is scheduled. Absent ⇒ `floor`, matching that
#                 script's fail-safe default.
#
# Writes into OUT_DIR:
#   summary.md              the step-summary block (table + coverage)
#   state.env               REDS / SKIPS / JOB_NO_SUMMARY / DIED_EARLY / POST_CAPTURE / CAPACITY / CARRIED / CANCELLED /
#                           UNSWEPT /
#                           RESIDUAL / TEARDOWN_UNVERIFIABLE / TEARDOWN_UNMEASURED /
#                           ENABLED_N / SKIP_N / TOTAL / COV_TITLE / COV_LABEL / RESIDUAL_LABEL /
#                           DIMENSION / DIMENSION_LABEL / IMAGER_LEAKS
#   failed-steps-<p>.txt    the failing step names for a POST_CAPTURE leg — written only for those
#   issue-red-<id>.md       one body per red leg, with its title on the first `title:` line
#   issue-body-coverage.md  the standing coverage-issue body
#   issue-residual-<p>.md   one body per cloud on the RESIDUAL list, with its title in the matching
#                           `.title` file — a MEASURED billing leak, filed separately from the reds
#                           because it is a separate claim (#4620)
#   issue-imager-leak.md    written only when IMAGER_LEAKS is non-empty, title in the matching `.title`
#                           — an unlabelled `hcloud-upload-image-*` server old enough to be a leak
#                           (#5645; see imager_leak_rows)
#   verdicts.json           {schema_version, run_id, run_attempt, dimension, scored, legs:[{cloud,
#                           status, scored}]} — the per-cloud leg status of EVERY cloud this run
#                           carries (PASS / FAIL / SKIP / CAPACITY — #9543 / CARRIED — the change gate / CANCELLED — #9988), scored or not. Read by
#                           scripts/programme-fetch.sh for beta predicate B9 (#9249); keyed by cloud
#                           slug, so a cloud the catalog adds or brings back needs no change here.
#   ledger.tsv              provider<TAB>verdict<TAB>detail<TAB>bundle — one row per PASS/FAIL leg,
#                           and a BLOCKED row per CAPACITY leg (#9543); only PROVABLY gate-off SKIPs
#                           and CARRIED legs (nothing ran, so there is no new proof) are omitted. The ledger step reuses this
#                           discovery instead of repeating the join that just lost a whole run.
set -uo pipefail

# dimension_label lives in resolve-dimension.sh — ONE mapping, so the title this renders (the dedup
# key) and the row the ledger step appends can never drift apart. Sourced, not executed (#1755).
# shellcheck source=scripts/e2e/resolve-dimension.sh
. "$(dirname "${BASH_SOURCE[0]}")/resolve-dimension.sh"

# THE SCORED CLOUDS ARE THE CATALOG'S, read on every derive (#6959). This line used to be
# `PROVIDERS="hetzner aws gcp azure alibaba"` and `TOTAL=5`; when the catalog retired alibaba
# (#6766) a scheduled run would have kept scoring it — an inert leg, and coverage "4 of 5" over a
# set nobody offers. derive() now asks scripts/e2e/lib/offered-clouds.sh, which reads
# packages/core/catalog/catalog.json and REFUSES (exit 2, nothing scored) when it cannot. CATALOG is
# overridable so the self-test can drive a fixture catalog; nothing in the workflow sets it.
# shellcheck source=scripts/e2e/lib/offered-clouds.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/offered-clouds.sh"
CATALOG="${CATALOG:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/packages/core/catalog/catalog.json}"

# The provision matrix's display name. Cross-checking existence means depending on it, and a rename
# would silently return us to "absence means never enabled" — so a jobs payload that contains jobs
# but NONE matching this prefix is reported as a wiring break rather than quietly believed.
PROVISION_JOB_PREFIX="${PROVISION_JOB_PREFIX:-Provision + verify + teardown}"
# The step whose conclusion answers "was the account swept?" (#2330). Overridable for the same
# reason PROVISION_JOB_PREFIX is: it is a DISPLAY NAME, and a rename here silently kills the
# cross-check. teardown_outcome reports `unknown`, never `done`, when it cannot find the step.
TEARDOWN_STEP_PREFIX="${TEARDOWN_STEP_PREFIX:-Guaranteed teardown}"

# ── discovery ──────────────────────────────────────────────────────────────────────────────────
# scan_summaries: every provision-summary.json under $PROOFS_DIR as
# path<TAB>provider<TAB>run_tag<TAB>outcome<TAB>verdict. Sorted so a tree with two candidate
# bundles resolves the same way twice.
scan_summaries() {
	local dir="$1" f
	[ -d "$dir" ] || return 0
	find "$dir" -type f -name provision-summary.json 2>/dev/null | LC_ALL=C sort | while IFS= read -r f; do
		jq -r --arg path "$f" \
			'[$path, (.provider // ""), (.run_tag // ""), (.outcome // "unknown"), (.verdict // "")] | @tsv' \
			"$f" 2>/dev/null || true
	done
}

# ── The post-teardown CLOUD MEASUREMENT (#4398). ────────────────────────────────────────────────
#
# Written by `sweep-probe.sh --record-verdict` in the provision job, immediately after the
# scope-locked `VERIFY_ONLY=1` re-list that runs below `Guaranteed teardown`, and uploaded as its
# own artifact. Same contract as a proof bundle and for the same reason (#1613): keyed on what the
# payload SAYS it is — `.provider` plus a `.run_tag` naming THIS run — never on where the artifact
# downloader put it.
TEARDOWN_VERIFY_FILE="${TEARDOWN_VERIFY_FILE:-teardown-verify.json}"

# scan_teardown_verdicts: every receipt under $PROOFS_DIR as provider<TAB>run_tag<TAB>verdict.
scan_teardown_verdicts() {
	local dir="$1" f
	[ -d "$dir" ] || return 0
	find "$dir" -type f -name "$TEARDOWN_VERIFY_FILE" 2>/dev/null | LC_ALL=C sort | while IFS= read -r f; do
		jq -r '[(.provider // ""), (.run_tag // ""), (.verdict // "")] | @tsv' "$f" 2>/dev/null || true
	done
}

# teardown_verdict <provider> — the receipt's verdict for this run, or `none`.
#
# `none` is NOT a fourth cloud state: it means no measurement was attached at all (the verification
# step never ran, its artifact never uploaded, or this run predates the step). The caller must not
# read it as CLEAN — that is the whole failure this change exists to remove — and must not read it
# as UNSWEPT either, which is a different, specific claim about the sweep being killed.
#
# A verdict this script does not recognise is also `none`. An unknown word is not evidence of an
# empty account.
#
# ⚠️ WORST WINS, and it is not first-past-the-post. Two receipts for one provider is not reachable
# through today's one-artifact-per-leg upload, but "not reachable today" is the state every
# resolution bug is in before it is reachable — and `find … | sort` resolves by PATH, so a `CLEAN`
# in a directory that sorts early would have silently outranked a `RESIDUAL` that sorts late. This
# whole file's thesis is that the ambiguous case must never resolve TOWARD clean. RESIDUAL (money
# is being spent) outranks UNVERIFIABLE (nobody knows) outranks CLEAN (measured empty).
#
# ⚠️ THE ATTEMPT IS PART OF THE IDENTITY, NOT DECORATION. The producer stamps
# `nightly-<run_id>-<run_attempt>`, and matching only `nightly-<run_id>-*` throws the attempt away —
# so attempt 1's receipt answers for attempt 2. That is not a corner case: a RE-RUN is exactly what
# happens after a flaky teardown, the stale receipt is the more optimistic one by construction (the
# first attempt is the one that did not finish), and worst-wins cannot save it because both look
# like "this run" to a prefix match.
#
# RUN_ATTEMPT unset is therefore FAIL-CLOSED and loud: no receipt is accepted and every leg reports
# UNMEASURED, which is the honest answer to "is this measurement about the run I am reporting on".
# Defaulting it to 1 would do the opposite — silently accept attempt 1's receipt on every re-run.
teardown_verdict() {
	local want="$1" prov tag v best="" self_tag
	if [ -z "${RUN_ATTEMPT:-}" ]; then
		if [ -z "${TEARDOWN_ATTEMPT_WARNED:-}" ]; then
			TEARDOWN_ATTEMPT_WARNED=1
			echo "::warning::RUN_ATTEMPT is unset, so a teardown verification receipt cannot be tied to THIS attempt — on a re-run the previous attempt's receipt would answer for this one. No receipt is accepted; every leg reports UNMEASURED. Pass RUN_ATTEMPT (github.run_attempt) to restore the axis." >&2
		fi
		echo none
		return 0
	fi
	self_tag="nightly-${RUN_ID:-}-${RUN_ATTEMPT}"
	while IFS="$(printf '\t')" read -r prov tag v; do
		[ "$prov" = "$want" ] || continue
		[ "$tag" = "$self_tag" ] || continue
		case "$v" in
		RESIDUAL) best=RESIDUAL ;;
		UNVERIFIABLE) [ "$best" = "RESIDUAL" ] || best=UNVERIFIABLE ;;
		CLEAN) [ -n "$best" ] || best=CLEAN ;;
		esac
	done <<-EOF
		$(scan_teardown_verdicts "${PROOFS_DIR:-proofs}")
	EOF
	printf '%s\n' "${best:-none}"
}

# teardown_receipt_path <provider> <verdict> — the path of THIS run's receipt for <provider>
# carrying <verdict>, or nothing. (#4620)
#
# teardown_verdict answers WHAT the cloud said. The issue filer has to quote the receipt's OWN words
# back — `.reason` and `.unverifiable[]` — so that whoever picks the issue up reads the measurement
# rather than this script's paraphrase of it, and it needs the file for that.
#
# Deliberately a SECOND reader over the same find rather than a fourth field on
# scan_teardown_verdicts: that function's tab-separated contract already has consumers whose
# `read -r prov tag v` would start swallowing a path into `$v`, silently, on the day someone widened
# it. One extra pass over a handful of receipts is cheaper than that.
#
# Both identity conditions from teardown_verdict apply here and are not optional: a receipt whose
# run_tag names a DIFFERENT ATTEMPT would put another run's reason into this run's issue, and the
# stale one is the more optimistic by construction. RUN_ATTEMPT unset ⇒ nothing is accepted, which
# matches teardown_verdict reporting UNMEASURED — so this can never be reached with a residual.
# cleanup_script_for <provider> — the sweeper file name for a provider. hetzner's is the one that
# does NOT follow the pattern (`hcloud-cleanup.sh`), and a sweep command naming a script that does
# not exist is worse than no command: it reads as authoritative and fails at the prompt.
cleanup_script_for() {
	case "$1" in
	hetzner) echo "hcloud-cleanup.sh" ;;
	*) echo "$1-cleanup.sh" ;;
	esac
}

teardown_receipt_path() {
	local want="$1" want_v="$2" f self_tag
	[ -n "${RUN_ATTEMPT:-}" ] || return 0
	self_tag="nightly-${RUN_ID:-}-${RUN_ATTEMPT}"
	while IFS= read -r f; do
		[ -n "$f" ] || continue
		jq -e --arg p "$want" --arg t "$self_tag" --arg v "$want_v" \
			'(.provider // "") == $p and (.run_tag // "") == $t and (.verdict // "") == $v' \
			"$f" >/dev/null 2>&1 || continue
		printf '%s\n' "$f"
		return 0
	done <<-EOF
		$(find "${PROOFS_DIR:-proofs}" -type f -name "$TEARDOWN_VERIFY_FILE" 2>/dev/null | LC_ALL=C sort)
	EOF
	return 0
}

# ── THE IMAGER UPLOAD HELPERS (#5645). ─────────────────────────────────────────────────────────
#
# The hcloud-talos/imager provider boots a rescue server named `hcloud-upload-image-<hex>` and
# labels it with NOTHING, so no scope-locked sweep can reach it and hcloud-cleanup.sh only reports
# it. For a year that report was a `::warning::` in a job log: server 168216231 appeared in the
# 2026-10-01 nightly teardown and was still listed in every nightly through 2026-10-07 — six days
# billing, under a warning printed every night. A warning nobody reads is not a guard.
#
# So the hetzner post-teardown receipt now carries each such server as a finding — id, name and
# the API's own `created` timestamp — and this script promotes it to a LEAK in the step summary and
# in its own issue body.
#
# ── HOW PERSISTENCE IS KNOWN, AND ITS BOUNDARY ───────────────────────────────────────────────────
#
# The issue's threshold is "existed across two or more consecutive nightlies", because an imager
# build takes minutes. This script is PURE — no network, no gh — and holds no history, so it does
# not count sightings. It reads AGE instead: `measured_at − created`, both from the one receipt.
# The server's creation time is the cloud's own fact, so it needs no state carried between runs and
# cannot be reset by a lost artifact or a renamed issue.
#
#   · The threshold is IMAGER_LEAK_MIN_AGE_HOURS, default 12. A helper born in nightly N's apply is
#     ~24h old when nightly N+1 measures it, so it is reported on its SECOND nightly — the issue's
#     threshold. One born in a dispatched run between nightlies is reported by the first nightly at
#     least 12h later. 12h is two orders of magnitude above a build's lifetime, so a build still in
#     flight on a concurrent run cannot be called a leak.
#   · "First seen" is reported as the creation time. It is the earliest moment ANY nightly could
#     have seen it, not the id of the nightly run that first did — that would need history this
#     script does not have. The age column says how many nightly slots it has spanned.
#   · A finding whose age cannot be computed (no `created`, or a timestamp jq cannot parse) is a
#     LEAK with age "unknown". This is a visibility report, never a delete, so the unsure case
#     resolves toward being SEEN.
#   · Only the HETZNER receipt of THIS run and attempt is read, the same identity rule as the
#     teardown axis. With no receipt this reports NOTHING about imager servers — no banner, no
#     IMAGER_LEAKS, no issue — and what the summary says instead depends on why there is none
#     (teardown_outcome decides, not this function):
#       - hetzner GATED OFF: its `Guaranteed teardown` is `skipped`, so the leg is `inert`. Nothing
#         looked at the account that night, and the summary is SILENT about imager servers. A leak
#         standing on such a night is only seen by the next night the leg runs.
#       - the verify step or its upload failed, or RUN_ATTEMPT is unset: the leg reads UNMEASURED,
#         whose banner says no measurement was attached.
#       - the teardown was killed: UNSWEPT.
#       - teardown_outcome's `unknown` arm — the jobs payload is absent or unreadable, or holds no
#         `Guaranteed teardown` step for the leg: the teardown axis has no case for it, so the
#         summary is SILENT about the account (the jobs-payload warning, when it fires, is the only
#         trace).
#       - job_exists is not `yes` (no matrix job for hetzner in the payload): teardown_outcome is
#         never asked, so the summary is SILENT here too.
#     In none of these is the absence presented as "no leak" — but in the gated-off, `unknown` and
#     no-job cases it is not presented as anything at all.
IMAGER_LEAK_MIN_AGE_HOURS="${IMAGER_LEAK_MIN_AGE_HOURS:-12}"

# teardown_receipt_for <provider> — this run+attempt's receipt for <provider>, whatever its verdict.
# The findings ride on every verdict: an imager helper is UNATTRIBUTABLE, which does not change it.
teardown_receipt_for() {
	local want="$1" f self_tag
	[ -n "${RUN_ATTEMPT:-}" ] || return 0
	self_tag="nightly-${RUN_ID:-}-${RUN_ATTEMPT}"
	while IFS= read -r f; do
		[ -n "$f" ] || continue
		jq -e --arg p "$want" --arg t "$self_tag" \
			'(.provider // "") == $p and (.run_tag // "") == $t' "$f" >/dev/null 2>&1 || continue
		printf '%s\n' "$f"
		return 0
	done <<-EOF
		$(find "${PROOFS_DIR:-proofs}" -type f -name "$TEARDOWN_VERIFY_FILE" 2>/dev/null | LC_ALL=C sort)
	EOF
	return 0
}

# imager_leak_rows — every imager upload server on THIS run's hetzner receipt, one per line, as
# id<TAB>name<TAB>created<TAB>age-hours<TAB>LEAK|YOUNG. A field with no value is the word `unknown`,
# never empty: TAB is IFS whitespace, so `read` would collapse an empty field and shift every column
# after it — an unknown age would be read as the class. An unknown age is always LEAK (see above).
imager_leak_rows() {
	local receipt min="$IMAGER_LEAK_MIN_AGE_HOURS"
	case "$min" in '' | *[!0-9]*) min=12 ;; esac
	receipt="$(teardown_receipt_for hetzner)"
	[ -n "$receipt" ] || return 0
	jq -r --argjson min "$min" '
		def ts: (. // "") | sub("\\.[0-9]+"; "") | sub("(\\+00:00|\\+0000|Z)$"; "Z")
			| (try fromdateiso8601 catch null);
		(.measured_at | ts) as $now
		| (.findings // [])[]
		| select(type == "object" and .kind == "imager-upload-server")
		| ((.created | ts) as $c | if $c == null or $now == null then null else (($now - $c) / 3600 | floor) end) as $age
		| [(.id // "unknown" | tostring), (.name // "unknown"),
		   (if (.created // "") == "" then "unknown" else .created end),
		   (if $age == null then "unknown" else ($age | tostring) end),
		   (if $age == null or $age >= $min then "LEAK" else "YOUNG" end)]
		| @tsv' "$receipt" 2>/dev/null || true
}

# summary_for <provider> <run_id> — the first bundle claiming this provider AND this run.
# `.run_tag` is written as nightly-<run_id>-<attempt> by demos/proofs/capture-proof.sh, so the
# prefix match is exact and a bundle from any other run is invisible here.
summary_for() {
	local want="$1" run_id="$2" path prov tag rest
	while IFS="$(printf '\t')" read -r path prov tag rest; do
		[ "$prov" = "$want" ] || continue
		case "$tag" in
		"nightly-${run_id}-"*) printf '%s\t%s\n' "$path" "$rest"; return 0 ;;
		esac
	done <<-EOF
		$(scan_summaries "$PROOFS_DIR")
	EOF
	return 1
}

# unscored_run_providers <run_id> <scored list> — every cloud THIS run has a leg for (a bundle whose
# run_tag names this run, or a provision matrix job) that is NOT in the scored list, space-separated
# and sorted. (#6959)
#
# The scored list is the catalog's offered set, so this is the dispatch-only case: a maintainer
# drives a hidden cloud by hand and the rollup still runs. Without it that leg's verdict would be
# invisible — a red on it filed nowhere — because derive() only iterates what it scores. Both
# sources are read, for the same reason existence has two sources everywhere else in this file: a
# leg that died before its capture leaves a job and no bundle. Only slug-shaped names are taken, so
# a malformed bundle cannot inject a table row or an issue title.
unscored_run_providers() {
	local run_id="$1" scored="$2" path prov tag rest found=""
	while IFS="$(printf '\t')" read -r path prov tag rest; do
		case "$tag" in "nightly-${run_id}-"*) ;; *) continue ;; esac
		found="${found} ${prov}"
	done <<-EOF
		$(scan_summaries "$PROOFS_DIR")
	EOF
	found="${found} $(jobs_payload 2>/dev/null | jq -r --arg pre "$PROVISION_JOB_PREFIX" '
		(.jobs // [])[] | .name | select(startswith($pre)) | capture("\\((?<p>[^()]*)\\)$")?.p // empty
	' 2>/dev/null | tr '\n' ' ')"
	# shellcheck disable=SC2086  # deliberate word splitting over the collected slugs.
	printf '%s\n' $found | grep -E '^[a-z0-9][a-z0-9-]*$' | LC_ALL=C sort -u | while IFS= read -r prov; do
		in_list "$scored" "$prov" || printf '%s ' "$prov"
	done | sed 's/ $//'
}

# jobs_payload — normalize the GitHub API's two valid shapes into one object. Plain `gh api`
# returns `{jobs:[...]}`; `gh api --paginate --slurp` returns `[{jobs:[...]}, ...]`. Keeping the
# normalization here means every reader below consumes the same complete job list and a future
# pagination change cannot make one reader disagree with another.
jobs_payload() {
	[ -n "${JOBS_JSON:-}" ] && [ -r "${JOBS_JSON:-}" ] || return 1
	jq -c 'if type == "array" then {jobs: [.[].jobs[]?]} else . end' "$JOBS_JSON"
}

# gate_off_bundle <summary-path> <run_id> — is this `outcome:skipped` bundle PROVABLY the
# workflow's gate-off proof, or is it a leg that DIED before the harness ever started? (#1922)
#
# `outcome` alone cannot tell them apart, and reading it as "inert" is the whole bug. On run
# 30882660761 alibaba's gate was ON — both E2E_ALIBABA_ROLE_ARN and E2E_ALIBABA_OIDC_PROVIDER_ARN
# have been set since 2026-08-03 — and its `Configure Alibaba credentials (RAM OIDC)` step failed
# with `400 MissingTimestamp`. The `always()` capture then ran with the step outcome it was handed
# and wrote `outcome:"skipped"` — carrying a verdict that literally reads `❌ FAILED at stage
# 'queued'` — which this rollup rendered as a SKIP row. No red was filed, the coverage issue (#1720)
# was refreshed with a body claiming a variable that IS set is unset, and SKIP_N said 2 where the
# truth was 1. #1850 (hetzner, `Install hcloud CLI` 404) is the same mechanism; #1723 the same family.
#
# So classify on the bundle's PROVENANCE — which emitter wrote it — and DEFAULT TO FAIL: only a
# bundle that is provably the gate-off one is inert. The two emitters are already distinguishable
# without any workflow change, and this mirrors EVERY condition the gate-off emitter checks (#1831 —
# a gate that reports on an emitter must mirror all of its conditions, not one of three):
#
#   .github/workflows/e2e-nightly.yml `Record gate-off proof`, `if: steps.gate.outputs.run == 'false'`
#     dir     demos/proofs/<provider>/gate-<run_id>-<run_attempt>/     ← the run-scoped literal
#     payload exactly {provider, run_tag, outcome:"skipped", verdict}  ← no deploy_stage, ever
#   demos/proofs/capture-proof.sh (the normal, gate-ON path)
#     dir     demos/proofs/<provider>/<UTC-stamp>/                     ← never starts with `gate-`
#     payload always carries deploy_stage (queued|planning|…)          ← written unconditionally
#
# The DIRECTORY NAME is the primary discriminator, preferred over sniffing field combinations: it is
# a literal only the gate-off step can write, it embeds the same run id + attempt the `run_tag`
# already anchors on, and it survives both artifact layouts (upload-artifact publishes
# `demos/proofs/<provider>/`, so the stamp/gate dir is the top level of the artifact and download
# preserves it whether or not the per-artifact wrapper dir is flattened — the #1613 hazard).
# The absent `deploy_stage` is a second, independent condition from the same emitter contract, so a
# real capture that somehow landed in a `gate-*` dir still cannot pass as inert.
#
# Every failure mode of this function — unreadable JSON, a run_tag that does not name this run, a
# directory name that does not match — returns non-zero, i.e. FAIL. A reporting layer whose failure
# mode is silence is worse than one that is occasionally noisy.
#
# RESIDUAL GAP, deliberately left to a separate change on the workflow side. Both conditions above
# are the emitter's contract MIRRORED here as literals; nothing compiles them together. Edit that
# step's `OUT=` path and every inert leg starts filing a red — loud and immediately obvious, which is
# the direction we want it to fail, but still a silent coupling. The airtight fix is for the gate-off
# step to STAMP its own provenance (e.g. `emitted_by: "gate-off"`), which this rollup would then read
# directly; that is a workflow edit and is sequenced separately. write_gate_off() in the self-test
# reconstructs the contract from the same two literals, so a drift shows up as a red test here.
gate_off_bundle() {
	local path="$1" run_id="$2" dir tag attempt
	dir="$(basename "$(dirname "$path")")"
	tag="$(jq -r '.run_tag // ""' "$path" 2>/dev/null || echo "")"
	# The attempt suffix, taken from the run_tag the bundle itself carries.
	# Quoted separately (SC2295): unquoted, $run_id would be read as a GLOB, not a literal.
	attempt="${tag#nightly-"${run_id}"-}"
	[ -n "$attempt" ] && [ "$attempt" != "$tag" ] || return 1
	jq -e 'has("deploy_stage") | not' "$path" >/dev/null 2>&1 || return 1
	# The emitter's own provenance stamp (#9284). actions/download-artifact extracts each bundle to
	# `proofs/e2e-proof-<provider>-<run_id>/`, so the `gate-<run>-<attempt>` directory below is
	# never what the rollup sees on a real night: every gate-off leg read as a red and re-filed
	# "e2e nightly: alibaba RED (floor)". Only `Record gate-off proof` writes this literal; the
	# capture path writes none and the cli-demo broker gate writes its own.
	if jq -e '.emitted_by == "gate-off"' "$path" >/dev/null 2>&1; then
		return 0
	fi
	[ "$dir" = "gate-${run_id}-${attempt}" ] || return 1
	return 0
}

# change_gate_bundle <summary-path> <run_id> — is this `outcome:unchanged` bundle PROVABLY the change
# gate's own (scripts/e2e/change-gate.sh, the workflow's `Record change-gate skip proof`)? That step
# writes exactly {provider, run_tag, outcome:"unchanged", emitted_by:"change-gate", verdict, green_sha,
# green_run_id} — no deploy_stage, a run_tag naming THIS run, and the full sha of the commit whose
# green run it carries. Anything short of all four is not provably a carry, and stays a FAIL.
change_gate_bundle() {
	local path="$1" run_id="$2"
	jq -e --arg pre "nightly-${run_id}-" '
		.emitted_by == "change-gate" and (has("deploy_stage") | not)
		and ((.run_tag // "") | startswith($pre))
		and ((.green_sha // "") | test("^[0-9a-f]{40}$"))
		and ((.green_run_id // "") | tostring | test("^[0-9]+$"))' "$path" >/dev/null 2>&1
}

# job_exists <provider> — did Actions create this cloud's matrix job?
# Echoes yes | no | unknown. `unknown` is deliberate and distinct from `no`: it means we could not
# ask, and the caller must NOT infer whether the gate was enabled.
job_exists() {
	local want="$1"
	jobs_payload | jq -e '(.jobs // []) | length > 0' >/dev/null 2>&1 || { echo unknown; return; }
	if ! jobs_payload | jq -e --arg pre "$PROVISION_JOB_PREFIX" \
		'[(.jobs // [])[] | select(.name | startswith($pre))] | length > 0' >/dev/null 2>&1; then
		echo unknown
		return
	fi
	if jobs_payload | jq -e --arg pre "$PROVISION_JOB_PREFIX" --arg p "$want" \
		'[(.jobs // [])[] | select((.name | startswith($pre)) and (.name | endswith("(" + $p + ")")))] | length > 0' \
		 >/dev/null 2>&1; then
		echo yes
	else
		echo no
	fi
}

# teardown_outcome <provider> — is this leg's cloud actually clean? (#2330, #4398)
#
# Echoes one of: done | RESIDUAL | UNVERIFIABLE | UNMEASURED | inert | UNSWEPT | unknown.
#
# ⚠️ `done` CHANGED MEANING IN #4398, and the change is the point. It used to mean "the teardown
# STEP reported a conclusion". It now means "the cloud was re-listed after the sweep and listed
# nothing for this run". The old meaning was an inference and could not be anything else: the step
# conclusion is a boolean, and the sweeper's own verdict is three-valued —
#
#     exit 0  the API answered and nothing survives      → CLEAN
#     exit 1  the API answered and something survives    → a LEAK
#     exit 4  the API did not answer                     → UNVERIFIABLE
#
# — of which Actions renders 1 and 4 as the same `failure`, and the old `*) echo "done"` then read
# BOTH of them as "swept". A leg that ended with an EKS control plane still billing, and a leg whose
# credential expired before it could look, were reported here as accounts that had been cleaned.
#
# Worse, these sweepers run under `set -e`: a sweep function that dies takes the process with it and
# finalize_verification never runs at all. The step goes red, nothing has looked at the cloud, and
# `done` was still the answer. So the measurement now comes from a SEPARATE, read-only pass
# (`VERIFY_ONLY=1`, below `Guaranteed teardown`) whose only job is to ask, and it travels as data —
# a receipt — not as a step conclusion.
#
# THE ORDER OF THE QUESTIONS IS LOAD-BEARING:
#
#   1. Did the sweep step reach a conclusion at all? An empty or `cancelled` conclusion is the
#      run-31459117502 fingerprint of a worker killed mid-sweep. That outranks everything, because
#      it means the sweep itself did not finish — #2330's UNSWEPT, unchanged.
#   2. Only then, what did the cloud say? CLEAN → `done`, a leak → RESIDUAL, could not ask →
#      UNVERIFIABLE.
#   3. No receipt → UNMEASURED. NOT `done`. A missing measurement is not an empty account, and this
#      is the state every leg reports until the verification step has ridden out to the default
#      branch — so it has to be a word of its own rather than a silent fallback to either side.
#
# …and BEFORE any of that, a `skipped` teardown step is `inert`: the gate was off, so the leg
# provisioned nothing and owes no measurement. See that arm for why it cannot be UNMEASURED.
#
# WHY THIS IS A SEPARATE QUESTION FROM PASS/FAIL. The rollup already reports a cancelled leg as
# FAIL — a job conclusion with no readable bundle is fixture #4's "RAN, NO SUMMARY … FAIL, never
# SKIP". What it could not say is whether resources are STILL STANDING. On run 31459117502 the
# board correctly read "aws RED (floor)", which a reader interprets as a provisioning failure and
# not as "an EKS control plane and a NAT gateway are billing right now". Nobody reading that
# would know to go and sweep. A red leg has to distinguish:
#
#   * it never provisioned            → nothing to sweep, the red is the whole story
#   * it provisioned and MAY BE STANDING → somebody has to look, today
#
# The fingerprint is exact and needs no new data: when the worker is killed mid-step the step
# record carries NO conclusion at all (the runner does not finish uploading it). So an empty — or
# explicitly `cancelled` — conclusion on the teardown step is this leak, and any other value means
# the sweep at least ran to a verdict.
#
# `unknown` is deliberate and distinct from `done`: no jobs payload, no matching job, or no
# matching step means we could not ask. Absence of evidence is not a swept account, and the caller
# must not report it as one.
teardown_outcome() {
	local want="$1" concl
	concl="$(jobs_payload | jq -r --arg pre "$PROVISION_JOB_PREFIX" --arg p "$want" --arg step "$TEARDOWN_STEP_PREFIX" '
		[ (.jobs // [])[]
		  | select((.name | startswith($pre)) and (.name | endswith("(" + $p + ")")))
		  | (.steps // [])[]
		  | select(.name | startswith($step))
		] | first | if . == null then "missing" else (.conclusion // "") end
	' 2>/dev/null || echo missing)"
	case "$concl" in
	missing)
		echo unknown
		return
		;;
	"" | null | cancelled)
		echo UNSWEPT
		return
		;;
	skipped)
		# ── A CLOUD THAT NEVER RAN IS NOT A CLOUD THAT WENT UNMEASURED. ──────────────────────────
		#
		# `Guaranteed teardown` carries `if: steps.gate.outputs.run == 'true' && always()`, so a
		# `skipped` conclusion means one thing only: this leg's gate is OFF. It provisioned nothing,
		# swept nothing, and owes no measurement.
		#
		# Without this arm it fell through to UNMEASURED and the banner then asserted, permanently
		# and about a cloud that has never touched an account, that "the step or its artifact upload
		# is broken and the money signal is silently off". Keeping "nothing ran" and "nobody
		# measured" apart is the entire reason UNMEASURED is its own word; collapsing them here
		# would make the one state that says "this pipeline is broken" fire on the one state that
		# proves nothing is wrong.
		echo inert
		return
		;;
	esac
	case "$(teardown_verdict "$want")" in
	# Quoted: bare `done` is a shell keyword and shellcheck reads it as a stray loop terminator.
	CLEAN) echo "done" ;;
	RESIDUAL) echo RESIDUAL ;;
	UNVERIFIABLE) echo UNVERIFIABLE ;;
	*) echo UNMEASURED ;;
	esac
}

# jobs_payload_is_broken: jobs exist but none is a provision leg ⇒ the display name moved and the
# cross-check is dead. Loud, because a silent degrade here is the whole bug.
jobs_payload_is_broken() {
	jobs_payload | jq -e '(.jobs // []) | length > 0' >/dev/null 2>&1 || return 1
	jobs_payload | jq -e --arg pre "$PROVISION_JOB_PREFIX" \
		'[(.jobs // [])[] | select(.name | startswith($pre))] | length == 0' >/dev/null 2>&1
}

# in_list <space-separated list> <item> — membership, the one shape this file's accumulators use.
# Written once because the ad-hoc `case " $list " in *" $item "*)` it replaces is easy to get
# subtly wrong (drop either padding space and `aws` starts matching inside `awsx`).
# list_without <space-list> <word> — the list without that word, space-separated.
list_without() {
	local out="" w
	for w in $1; do [ "$w" = "$2" ] || out="$out $w"; done
	printf '%s' "$out"
}

# quarantine_entry <cloud> <dimension> — prints "owner <o>, <issue>, until <date>" and succeeds when
# QUARANTINE_FILE (default demos/proofs/quarantine.json) holds an UNEXPIRED entry for exactly that
# cloud and dimension. Fails closed: a missing file quarantines nothing, and an unreadable one also
# quarantines nothing (with an ::error::), because the failure mode of a broken ledger must be "every
# red is red", never "every red is hidden". `expires` is an ISO date, inclusive, compared in UTC
# against QUARANTINE_TODAY (default: today) so the self-test can pin the clock.
quarantine_entry() {
	local f="${QUARANTINE_FILE:-demos/proofs/quarantine.json}" today
	[ -f "$f" ] || return 1
	today="${QUARANTINE_TODAY:-$(date -u +%Y-%m-%d)}"
	if ! jq -e '.entries | type == "array"' "$f" >/dev/null 2>&1; then
		echo "::error::${f} is not {\"entries\": [...]} — quarantining nothing" >&2
		return 1
	fi
	jq -er --arg c "$1" --arg d "$2" --arg t "$today" '
		[.entries[]
		 | select(.cloud == $c and .dimension == $d)
		 | select((.owner // "") != "" and (.issue // "") != "")
		 | select((.expires // "") | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}$"))
		 | select(.expires >= $t)]
		| (first // empty)
		| "owner \(.owner), \(.issue), until \(.expires)"' "$f" 2>/dev/null
}

in_list() {
	case " ${1} " in
	*" ${2} "*) return 0 ;;
	*) return 1 ;;
	esac
}

# job_conclusion <provider> — the Actions conclusion of this cloud's matrix JOB (#2512).
# Echoes success | failure | cancelled | skipped | … | unknown.
#
# WHY A PASSING BUNDLE IS NOT A PASSING LEG. `Capture proof` is NOT the last step of the provision
# job. `Guaranteed teardown` and `CLI-only demo bar` both run after it, deliberately — the bar was
# MOVED below the capture (see e2e-nightly.yml, "Only the ORDER moves, so the provisioning proof
# gets to run and record a real verdict before the bar reports on itself") while keeping its verdict
# fail-closed. That reordering created a leg state this rollup had no vocabulary for: bundle says
# `outcome: success`, job says `failure`.
#
# Nothing classified such a leg as red, so `reds` came back EMPTY on a `failure` matrix and the
# matrix fallback below fired — filing "matrix RED (<dim> · no per-leg proof)", a body asserting
# that no cloud produced a bundle, in the very same job that had just read that cloud's bundle and
# appended its PASS row to the parity ledger. It happened four nights running: #2512 (floor, run
# 32816061207, azure), #2631 (byo, 32878485034), #2640 (addons, 32883521925) and #2657 (day2,
# 32886071207) — all four with `recorded: PASS → e2e-proof-<cloud>-<run>` in the same step log.
#
# e2e-nightly.yml's own header already promised this cross-check — "derived from each leg's
# provision-summary.json, cross-checked against that leg's JOB CONCLUSION" — but only EXISTENCE was
# ever read (job_exists). This reads the conclusion the comment names.
#
# `unknown` is deliberate and distinct from every real conclusion: it means we could not ask (no
# payload, unreadable payload, no matching job, or a job still running with a null conclusion), and
# the caller must NOT infer a verdict from it. The matrix fallback below states that degraded case
# rather than reusing the "no bundle" wording for it.
job_conclusion() {
	local want="$1" c
	c="$(jobs_payload | jq -r --arg pre "$PROVISION_JOB_PREFIX" --arg p "$want" '
		[ (.jobs // [])[]
		  | select((.name | startswith($pre)) and (.name | endswith("(" + $p + ")")))
		] | first | if . == null then "" else (.conclusion // "") end
	' 2>/dev/null || echo "")"
	case "$c" in
	"" | null) echo unknown ;;
	*) echo "$c" ;;
	esac
}

# failed_steps <provider> — comma-joined names of this job's steps whose conclusion is `failure`.
#
# This is what turns "the job went red after the capture" into an ACTIONABLE issue: the step name is
# the whole diagnosis, and it is already sitting in the jobs payload. Called ONLY after
# job_conclusion has returned `failure`, which already establishes that the payload is readable and
# that this cloud's job is in it — so an empty result here means "the job list names no failed
# step", never "could not ask". The caller renders that distinction rather than printing an empty
# list, because a blank where a cause belongs reads as "no cause" (#2512 is that mistake once
# already).
failed_steps() {
	local want="$1"
	jobs_payload | jq -r --arg pre "$PROVISION_JOB_PREFIX" --arg p "$want" '
		[ (.jobs // [])[]
		  | select((.name | startswith($pre)) and (.name | endswith("(" + $p + ")")))
		  | (.steps // [])[]
		  | select((.conclusion // "") == "failure")
		  | .name
		] | join(", ")
	' 2>/dev/null || true
}

# ── derivation ─────────────────────────────────────────────────────────────────────────────────
# imager_leak_table <rows> — the LEAK rows of imager_leak_rows as a markdown table.
imager_leak_table() {
	local id name created age class
	printf '%s\n' "| server id | name | created (first seen) | age at this nightly | bills while stopped |"
	printf '%s\n' "|---|---|---|---|---|"
	while IFS="$(printf '\t')" read -r id name created age class; do
		[ "$class" = "LEAK" ] || continue
		case "$age" in '' | *[!0-9]*) age="unknown" ;; *) age="${age}h" ;; esac
		printf '| `%s` | `%s` | %s | %s | yes |\n' "$id" "$name" "${created:-unknown}" "$age"
	done <<-EOF
		$1
	EOF
}

# The line a deploy prints when it FAILS on cloud capacity (provisioner.CapacityVerdictBanner in
# packages/core/provisioner/capacity.go). The runner prints it once, for the final outcome only — an
# attempt that was retried and then succeeded prints none — and demos/proofs/capture-proof.sh copies
# it from the runner log into the bundle's summary.txt.
CAPACITY_VERDICT_BANNER="DEPLOY FAILED ON CLOUD CAPACITY:"

# capacity_banner <provision-summary.json path> — prints the bundle's capacity verdict line and
# succeeds when the leg's deploy failed on cloud capacity (#9543); fails otherwise.
#
# It reads summary.txt BESIDE the summary, i.e. the same bundle — never a file found elsewhere in
# the tree, which could be another run's. Absent or unreadable ⇒ not capacity ⇒ the leg stays FAIL:
# the default this rollup holds everywhere is that a red leg is red unless proven otherwise.
capacity_banner() {
	local summary line
	summary="$(dirname "$1")/summary.txt"
	[ -f "$summary" ] || return 1
	line="$(grep -F -- "$CAPACITY_VERDICT_BANNER" "$summary" 2>/dev/null | tail -1)" || return 1
	[ -n "$line" ] || return 1
	# The banner and what follows it, without the log line's timestamp or prefix; one line, no pipes.
	line="${line#*"$CAPACITY_VERDICT_BANNER"}"
	line="$(printf '%s' "$line" | tr -d '\r' | cut -c1-300)"
	printf '%s\n' "${line# }"
}

derive() {
	local run_id="${RUN_ID:?RUN_ID is required — it is what scopes a bundle to this run}"
	# The scored set, from the catalog (#6959). A catalog that cannot be read is a REFUSAL: nothing is
	# rendered, no state.env is written, and the step goes red — so the workflow cannot go on to post
	# a coverage of 0/0, close the coverage issue as "full", or file nothing for a red leg.
	local PROVIDERS TOTAL refusal
	if ! PROVIDERS="$(offered_clouds "$CATALOG" 2>/dev/null)"; then
		refusal="$(offered_clouds "$CATALOG" 2>&1 >/dev/null)"
		echo "::error::nightly-rollup ${refusal:-REFUSED: the scored cloud set could not be read from ${CATALOG}} — no verdict is derived, because a coverage score over an unknown set of clouds is not a measurement."
		return 2
	fi
	# shellcheck disable=SC2086  # deliberate word splitting over the catalog's slugs.
	TOTAL="$(printf '%s\n' $PROVIDERS | grep -c .)"
	# Legs of THIS run for a cloud the catalog does not score — a dispatch-only (hidden) cloud driven
	# by hand. Still derived and reported, so a red on it is filed like any other; never counted in
	# TOTAL or in the inert list, because coverage is a claim about the OFFERED clouds only.
	local unscored
	unscored="$(unscored_run_providers "$run_id" "$PROVIDERS")"
	local out="${OUT_DIR:-${RUNNER_TEMP:-}}"
	[ -n "$out" ] || out="$(mktemp -d)"
	mkdir -p "$out"
	: >"$out/ledger.tsv"

	local reds="" skips="" job_no_summary="" died_early="" p hit path outcome verdict detail status exists stage
	# Legs whose cloud sweep never reached a conclusion — resources may still be BILLING (#2330).
	local unswept=""
	# The post-teardown cloud measurement (#4398), one accumulator per state. THREE lists and not
	# one flag, because they are three different asks: RESIDUAL is "somebody has to go and delete
	# something today", td_unverifiable is "somebody has to go and LOOK, because nobody could",
	# and td_unmeasured is "the instrument did not report" — a defect in this pipeline, not in the
	# cloud. Collapsing any pair of them is how a real finding gets read as the other one's noise.
	local residual="" td_unverifiable="" td_unmeasured=""
	# Legs whose bundle says PASS. Kept because the matrix fallback below MUST be able to tell
	# "nothing produced a bundle" from "everything did and they all passed" — those two states had
	# one issue body between them, and it asserted the first (#2512).
	local passes=""
	# Legs whose provisioning PASSED and whose JOB then went red — a red outside the proof window
	# (#2512). A subset of `reds`, exported separately so the ledger/notification steps can name the
	# failure mode, exactly as DIED_EARLY does for #1922.
	local post_capture="" concl steps
	# Legs whose deploy failed because the CLOUD had no capacity for a size the run asked for
	# (#9543) — see capacity_banner(). Not a red: no issue is filed for them and the matrix fallback
	# does not fire on them. They are not PASS either: nothing was proven.
	local capacity="" cap_line
	# `<cloud>=<region>` for each capacity leg: the region the cloud was full in. The workflow's
	# capacity-retry step reads it to re-dispatch the leg ONCE in a different entry of that cloud's
	# pool (scripts/e2e/region-pools.json), so the retry never lands in the region that just refused.
	local capacity_regions="" cap_region
	# Legs that FAILED but are QUARANTINED (demos/proofs/quarantine.json): a named owner, an open
	# issue and an expiry. Kubernetes' `[Flaky]` rule — the leg still runs and is still reported,
	# but files no red issue and does not count in REDS. An EXPIRED entry quarantines nothing.
	local quarantined="" q_note
	# Legs the change gate did not run (founder ruling 2026-12-22): nothing that can reach this cloud
	# changed since a green run on it within the weekly canary window, so that green is CARRIED. Not
	# a red, not an inert (unwired) leg; B9 counts it green because the code is the proven code.
	local carried=""
	# Legs whose matrix job was CANCELLED before it wrote any summary (#9988): a human (or a run-level
	# cancel) stopped it before `Capture proof`, which is `always()` and runs even after the T2 step's
	# own timeout — so a leg with no bundle and a `cancelled` job never reached a verdict at all. Not a
	# red (run 51666865612's aws leg was cancelled 4 seconds in, and #9988 was filed as "aws RED
	# (day2)" while the next day2 dispatch passed); not a PASS either, so B9 cannot count it green.
	local cancelled=""
	# One `cloud<TAB>status<TAB>scored` row per leg, in table order, for verdicts.json (#9249).
	local verdict_rows="" scored_flag

	if jobs_payload_is_broken; then
		echo "::warning::the jobs payload has no job starting with '${PROVISION_JOB_PREFIX}' — the existence cross-check is DEAD (was the matrix job renamed?). Falling back to proof-presence, which cannot tell a red leg from an unwired one."
	fi

	{
		echo "## E2E nightly — ${TOTAL}-cloud verdict rollup"
		echo
		echo "matrix result: \`${MATRIX_RESULT:-unknown}\` · [run](${RUN_URL:-})"
		echo
		echo "| cloud | status | detail |"
		echo "|---|---|---|"
	} >"$out/summary.md"

	for p in $PROVIDERS $unscored; do
		hit="$(summary_for "$p" "$run_id" || true)"
		exists="$(job_exists "$p")"
		if [ -n "$hit" ]; then
			path="${hit%%	*}"
			outcome="$(jq -r '.outcome // "unknown"' "$path" 2>/dev/null || echo unknown)"
			verdict="$(jq -r '.verdict // ""' "$path" 2>/dev/null || echo "")"
			detail="${verdict:-$outcome}"
			if [ "$outcome" = "success" ]; then
				# The PARITY LEDGER row stays PASS on the bundle's evidence, whatever the job did
				# afterwards. That ledger measures one thing — did provisioning work on this cloud —
				# and it did: the harness ran, ArgoCD went Healthy+Synced, the capture recorded it.
				# Downgrading the row because a LATER step failed would erase a real proof.
				printf '%s\t%s\t%s\t%s\n' "$p" "PASS" "$detail" "e2e-proof-${p}-${run_id}" >>"$out/ledger.tsv"
				# The LEG verdict is a different question, and it is the job that answers it. A red
				# job is a red leg even on a green bundle (#2512) — see job_conclusion() for the four
				# nights this cost. Only `failure` counts: a `cancelled` job is a human or a timeout,
				# it does not aggregate to MATRIX_RESULT=failure, and filing a red for it would train
				# the signal into noise.
				concl="$(job_conclusion "$p")"
				if [ "$concl" = "failure" ]; then
					status="FAIL"
					steps="$(failed_steps "$p")"
					# Distinguish "no step is marked failed" from "we could not ask". We CAN ask —
					# job_conclusion already proved the payload readable — so an empty list is a real
					# and reportable answer (a job can go red in `Set up job` or a post step, neither
					# of which lands in `steps[]` with a failure conclusion).
					[ -n "$steps" ] || steps="none — the job list marks no step \`failure\` (set-up or post step?)"
					detail="provisioned OK (bundle PASS) but the JOB went red AFTER the capture — failing step(s): ${steps}"
					reds="$reds $p"
					post_capture="$post_capture $p"
					printf '%s\n' "$steps" >"$out/failed-steps-${p}.txt"
				else
					status="PASS"
					passes="$passes $p"
				fi
			elif [ "$outcome" = "unchanged" ] && change_gate_bundle "$path" "$run_id"; then
				status="CARRIED"
				detail="${verdict:-unchanged since a green run}"
				carried="$carried $p"
			elif [ "$outcome" = "skipped" ] && gate_off_bundle "$path" "$run_id"; then
				# Provably the gate-off emitter's own bundle: correct, inert, nothing to report.
				status="SKIP"
				# An unscored (dispatch-only) cloud's gate-off is not an inert OFFERED leg (#6959).
				in_list "$unscored" "$p" || skips="$skips $p"
			elif [ "$outcome" = "skipped" ]; then
				# `outcome:skipped` from the CAPTURE path — the leg's gate was on and it died before
				# the harness started (a credentials/CLI-install step failed, so every later step
				# green-skipped). That is a red, not an unwired cloud (#1922).
				status="FAIL"
				stage="$(jq -r '.deploy_stage // "unknown"' "$path" 2>/dev/null || echo unknown)"
				detail="died before the harness (stage \`${stage}\`) — skipped by a failed setup step, NOT a gate-off"
				reds="$reds $p"
				died_early="$died_early $p"
				printf '%s\t%s\t%s\t%s\n' "$p" "$status" "$detail" "e2e-proof-${p}-${run_id}" >>"$out/ledger.tsv"
			elif cap_line="$(capacity_banner "$path")"; then
				# The runner's own verdict: the cloud refused the create for want of room for the size,
				# after the one retry it is allowed (#9543). A full region is not a product regression,
				# so it files no red — but it proved nothing, so it is not a PASS either, and its
				# ledger row is BLOCKED, the verdict that ledger already uses for "could not be tested".
				status="CAPACITY"
				detail="cloud out of capacity — not a product regression: ${cap_line}"
				capacity="$capacity $p"
				cap_region="$(jq -r '.region // ""' "$path" 2>/dev/null || true)"
				case "$cap_region" in "" | unknown | *[!a-z0-9-]*) ;; *) capacity_regions="$capacity_regions ${p}=${cap_region}" ;; esac
				printf '%s\t%s\t%s\t%s\n' "$p" "BLOCKED" "$detail" "e2e-proof-${p}-${run_id}" >>"$out/ledger.tsv"
			else
				status="FAIL"
				reds="$reds $p"
				printf '%s\t%s\t%s\t%s\n' "$p" "$status" "$detail" "e2e-proof-${p}-${run_id}" >>"$out/ledger.tsv"
			fi
		elif [ "$exists" = "yes" ] && [ "$(job_conclusion "$p")" = "cancelled" ]; then
			# The job exists, wrote no summary, and was CANCELLED — stopped before the always() capture
			# could run, so nothing was measured. Same reasoning as the PASS-bundle branch above: only
			# `failure` files a red, because a cancel is somebody's decision, and filing a red for it
			# trains the signal into noise. No ledger row: there is no proof to point at. The teardown
			# axis below still asks this leg, so a cancel that left resources standing stays loud.
			status="CANCELLED"
			detail="matrix job was cancelled before it wrote a summary — no verdict, files no red"
			cancelled="$cancelled $p"
		elif [ "$exists" = "yes" ]; then
			# The matrix job exists but emitted no explicit success/failure/skip summary. That is a
			# failure to report, not evidence that the cloud's gate was off.
			status="FAIL"
			detail="matrix job produced no readable explicit summary"
			reds="$reds $p"
			job_no_summary="$job_no_summary $p"
			printf '%s\t%s\t%s\t%s\n' "$p" "FAIL" "$detail" "e2e-proof-${p}-${run_id}" >>"$out/ledger.tsv"
		else
			status="SKIP"
			detail="gate off — no secret/var wired"
			in_list "$unscored" "$p" || skips="$skips $p"
		fi
		# ── Quarantine (demos/proofs/quarantine.json). Only a FAIL is ever quarantined: a PASS needs
		#    no excuse, and CAPACITY / SKIP are already not reds. The leg keeps its row, its ledger
		#    FAIL and its job conclusion; what it loses is the red issue and its place in REDS.
		if [ "$status" = "FAIL" ] && q_note="$(quarantine_entry "$p" "${E2E_DIMENSION:-floor}")"; then
			status="QUARANTINED"
			quarantined="$quarantined $p"
			reds="$(list_without "$reds" "$p")"
			post_capture="$(list_without "$post_capture" "$p")"
			died_early="$(list_without "$died_early" "$p")"
			job_no_summary="$(list_without "$job_no_summary" "$p")"
			detail="quarantined (${q_note}) — still a FAIL, files no red: ${detail}"
		fi
		# ── Teardown outcome (#2330). Asked for every leg that RAN, independent of pass/fail:
		#    a green leg whose sweep was killed is still billing, and a red leg that never
		#    provisioned has nothing to sweep. The distinction is the signal, not the verdict.
		if [ "$exists" = "yes" ]; then
			case "$(teardown_outcome "$p")" in
			UNSWEPT)
				unswept="$unswept $p"
				detail="${detail} — ⚠️ TEARDOWN DID NOT COMPLETE, resources may still be billing"
				;;
			RESIDUAL)
				# The verdict is DELIBERATELY not the leg's PASS/FAIL (#4398). "Did provisioning
				# work" and "is the account clean" are two claims about two different things, which
				# is why this axis has been orthogonal since #2330; a residual finding that flipped a
				# green leg red would put a cleanup defect in a provisioning issue's title. It is
				# loud instead: this row, its own banner below, and its own state.env key.
				residual="$residual $p"
				detail="${detail} — 💸 RESIDUAL: the cloud was re-listed AFTER the sweep and still lists resources for this run"
				;;
			UNVERIFIABLE)
				td_unverifiable="$td_unverifiable $p"
				detail="${detail} — ⚠️ teardown UNVERIFIED: the post-sweep re-list could not answer, so nothing proves this account is empty"
				;;
			UNMEASURED)
				# No per-row suffix: until the verification step has ridden dev → staging → main
				# this is EVERY leg, and a warning on every row is a warning nobody reads. One
				# collective line below instead — but never silence, because "the instrument did not
				# report" and "the cloud is clean" are exactly the two things #4398 exists to split.
				td_unmeasured="$td_unmeasured $p"
				;;
			esac
		fi
		if in_list "$unscored" "$p"; then
			# Outside the score. Its SKIP (if any) was kept out of `skips` above, so it neither counts
			# against coverage nor lands in the coverage issue's "needs" table.
			detail="${detail} — not scored: the catalog does not offer ${p}, so this leg is outside the coverage count"
		fi
		detail="${detail//|/\\|}"
		echo "| ${p} | ${status} | ${detail} |" >>"$out/summary.md"
		scored_flag=true
		in_list "$unscored" "$p" && scored_flag=false
		verdict_rows="${verdict_rows}${p}	${status}	${scored_flag}
"
	done

	# A wholesale matrix failure that produced no per-leg verdict at all is still red. It is labelled
	# `(matrix)` and NOT `job`: the label lands in an issue title, the title IS the dedup key, and
	# `job` was indistinguishable from a cloud name — so every cloud's red collapsed onto one
	# nameless issue (#1601).
	#
	# It is TWO states, not one, and they need different words (#2512). The condition tests "no cloud
	# was classified red" — it never tested what the issue body went on to assert, that no cloud
	# produced a bundle. A run whose leg passed provisioning, wrote a bundle, and then went red on a
	# step below the capture landed here and was told the opposite of the truth, with an instruction
	# ("A leg that ran and left no bundle usually died before the always() proof capture") that sent
	# four readers looking for a missing artifact that was sitting in the run.
	#
	# The per-leg cross-check above now attributes that case to its cloud, so reaching this branch
	# WITH passes means the jobs payload could not answer — degraded, and it says so.
	local matrix_red=""
	# A capacity leg's job is red too, and it IS attributed — to the cloud — so it must not reach
	# the unattributed fallback either (#9543).
	# A quarantined leg is attributed too, to its cloud and its quarantine entry.
	if [ "${MATRIX_RESULT:-}" = "failure" ] && [ -z "${reds// /}" ] && [ -z "${capacity// /}" ] && [ -z "${quarantined// /}" ]; then
		if [ -n "${passes// /}" ]; then
			matrix_red="unattributed"
			echo "| (matrix) | FAIL | matrix red, but every leg that ran left a PASS bundle:${passes} — and no leg's job conclusion reads \`failure\`, so the red cannot be attributed |" >>"$out/summary.md"
		else
			matrix_red="no-proof"
			echo "| (matrix) | FAIL | provision matrix failed with no per-leg proof bundle |" >>"$out/summary.md"
		fi
		reds="$reds matrix"
	fi

	# The imager upload helpers (#5645): LEAK rows go to a banner, the state file and an issue body;
	# YOUNG rows are named but not called leaks, because a concurrent build may still own them.
	local imager_rows imager_leaks="" imager_young="" i_id i_class
	imager_rows="$(imager_leak_rows)"
	while IFS="$(printf '\t')" read -r i_id _ _ _ i_class; do
		[ -n "$i_id" ] || continue
		if [ "$i_class" = "LEAK" ]; then
			imager_leaks="${imager_leaks} ${i_id}"
		else
			imager_young="${imager_young} ${i_id}"
		fi
	done <<-EOF
		$imager_rows
	EOF

	local skip_n enabled_n
	skip_n="$(printf '%s' "$skips" | wc -w | tr -d ' ')"
	enabled_n=$((TOTAL - skip_n))
	{
		echo
		if [ "$skip_n" -eq 0 ]; then
			echo "**Coverage: ${enabled_n}/${TOTAL} clouds enabled** — every leg is wired."
		else
			echo "**Coverage: ${enabled_n}/${TOTAL} clouds enabled** · inert (gate off):${skips}"
			echo
			echo "> An inert leg proves nothing. See \`docs/testing/e2e-nightly-enablement.md\` to wire one."
		fi
		if [ -n "${job_no_summary// /}" ]; then
			echo
			echo "> ⚠️ Matrix job left no readable explicit summary:${job_no_summary} — counted as FAIL, not as an unwired leg."
		fi
		if [ -n "${died_early// /}" ]; then
			echo
			echo "> ⚠️ Gate ON but the leg never reached the harness:${died_early} — \`outcome: skipped\` from the capture path, not the gate-off proof. Counted as FAIL, and NOT as an unwired leg (#1922)."
		fi
		if [ -n "${capacity// /}" ]; then
			echo
			echo "> ☁️ Cloud OUT OF CAPACITY:${capacity} — the cloud refused a create for want of room for the"
			echo "> requested size, after the runner's one retry (#9543). Not a product regression, so no red"
			echo "> issue is filed; but nothing was proven either, so the leg is not green. If it repeats, move"
			echo "> the leg's size, zone or region."
		fi
		if [ -n "${quarantined// /}" ]; then
			echo
			echo "> 🧪 QUARANTINED:${quarantined} — a FAIL under an unexpired entry in \`demos/proofs/quarantine.json\`"
			echo "> (owner, issue, expiry). Still reported and still FAIL in the parity ledger; no red issue is"
			echo "> filed. An entry stops quarantining the day it expires, so a flake cannot hide for good."
		fi
		if [ -n "${cancelled// /}" ]; then
			echo
			echo "> ⏹️ CANCELLED before any verdict:${cancelled} — the matrix job was cancelled before \`Capture proof\`"
			echo "> ran, so it proves nothing either way. No red issue is filed; the leg is not green."
		fi
		if [ -n "${carried// /}" ]; then
			echo
			echo "> ♻️ Not re-run, green CARRIED:${carried} — nothing that can reach these clouds changed since their"
			echo "> last green run (scripts/e2e/change-gate.sh), and the weekly canary re-proves each within 7 days."
		fi
		if [ -n "${post_capture// /}" ]; then
			echo
			echo "> ⚠️ Red BELOW the proof window:${post_capture} — provisioning passed and the bundle proves it, then a"
			echo "> step after \`Capture proof\` failed. The leg is FAIL here because its job is red, while the"
			echo "> provisioning-parity ledger keeps its PASS row: those are two different questions and this is the"
			echo "> one run shape where they disagree. Read the named step, not the deploy spine (#2512)."
		fi
		# The money line (#2330). Deliberately separate from the PASS/FAIL table: the verdict says
		# whether the product worked, this says whether the account is clean. Run 31459117502 was
		# correctly red AND left ~$105/mo standing, and nothing on the board said the second part.
		if [ -n "${unswept// /}" ]; then
			echo
			echo "> 💸 **TEARDOWN DID NOT COMPLETE:${unswept}** — the cloud sweep step reached no conclusion, so"
			echo "> resources from this run MAY STILL BE BILLING. This is not the same as a red leg: a leg that"
			echo "> never provisioned has nothing to sweep, and this one may have."
			echo ">"
			echo "> \`e2e-orphan-reaper.yml\` reclaims these out-of-band on its next scheduled run — but it only"
			echo "> fires from the DEFAULT BRANCH, so confirm it is live before assuming it has been handled."
			echo "> To sweep now: \`ALETHIA_E2E_ENV=<run_id>-<attempt> ALETHIA_E2E_REGION=<region> ./scripts/e2e/<cloud>-cleanup.sh\`"
		fi
		# ── The three post-teardown measurement states (#4398). Separate blocks, separate asks. ──
		if [ -n "${residual// /}" ]; then
			echo
			echo "> 💸 **RESIDUAL CLOUD RESOURCES:${residual}** — the sweep RAN and reached a conclusion, and the"
			echo "> scope-locked re-list that followed it STILL LISTED resources for this run. This is a measurement,"
			echo "> not an inference: the cloud was asked after the teardown and answered that something is there."
			echo ">"
			echo "> It deliberately does NOT change the PASS/FAIL verdict above. Provisioning working and the account"
			echo "> being clean are two different claims — the same reason the teardown axis has been orthogonal"
			echo "> since #2330 — and a cleanup defect filed under a provisioning title gets read as a provisioning"
			echo "> defect. Verification LISTS and REPORTS; reclaiming stays \`e2e-orphan-reaper.yml\`'s job, because"
			echo "> two things that both delete are two things that can disagree."
			echo ">"
			echo "> To sweep now: \`ALETHIA_E2E_ENV=<run_id>-<attempt> ALETHIA_E2E_REGION=<region> ./scripts/e2e/<cloud>-cleanup.sh\`"
		fi
		if [ -n "${td_unverifiable// /}" ]; then
			echo
			echo "> ⚠️ **TEARDOWN UNVERIFIED:${td_unverifiable}** — the post-sweep re-list could not answer. A probe"
			echo "> that failed and an empty account look identical, so this is NOT a clean result: treat it as a"
			echo "> possible leak and confirm by hand. The receipt in the leg's \`e2e-teardown-verify-<cloud>-<run>\`"
			echo "> artifact names which resource types could not be checked, and why."
		fi
		if [ -n "${td_unmeasured// /}" ]; then
			echo
			echo "> ℹ️ **No post-teardown cloud measurement:${td_unmeasured}** — the sweep reached a conclusion, but"
			echo "> no verification receipt was attached, so nothing here says the account is empty. That is a gap in"
			echo "> THIS pipeline, not a finding about the cloud. Expected on any run whose provision job predates"
			echo "> the \`VERIFY_ONLY=1\` step (#4398); if it persists after that step is live on the default branch,"
			echo "> the step or its artifact upload is broken and the money signal is silently off."
		fi
		if [ -n "${imager_leaks// /}" ]; then
			echo
			echo "> 💸 **LEAK — hcloud-upload-image server(s) still billing:${imager_leaks}** — an unlabelled imager"
			echo "> upload helper at least ${IMAGER_LEAK_MIN_AGE_HOURS}h old, so it has outlived any image build. **A stopped"
			echo "> server still bills.** No sweep deletes it: it carries no label, so nothing can tie it to a run (#2463)."
			echo ">"
			imager_leak_table "$imager_rows" | sed 's/^/> /'
		fi
		if [ -n "${imager_young// /}" ]; then
			echo
			echo "> ℹ️ hcloud-upload-image server(s) younger than ${IMAGER_LEAK_MIN_AGE_HOURS}h:${imager_young} — possibly a"
			echo "> concurrent run's image build still in flight, so NOT yet a leak. The next nightly re-judges it."
		fi
	} >>"$out/summary.md"

	# ── issue bodies. Rendered here so their CONTENT is under test; the workflow only posts them. ──
	#
	# The DIMENSION belongs in the red title because the title IS the dedup key (#1755). Keyed on the
	# cloud alone, the floor and full-bar runs collapse onto one issue that silently re-points at
	# whichever ran last: on 2026-08-02 the full bar's five apply-stage defects were deduped away
	# against the floor's ArgoCD failure and had to be filed by hand. Dedup stays PER-DIMENSION, not
	# per-run — three consecutive floor reds still land on one issue, which is the behaviour that
	# makes this a tracker rather than a firehose.
	local dim dim_label
	dim="${E2E_DIMENSION:-floor}"
	# `|| return $?` because this script runs under `set -uo pipefail` and NOT `-e`: without it, a
	# refusal from dimension_label leaves `dim_label` empty and the filer renders
	# `e2e nightly: aws RED ()` — a title that dedups every unknown dimension onto ONE issue, which
	# is the collision the refusal exists to prevent, wearing a different name (#4084).
	dim_label="$(dimension_label "$dim")" || return $?
	# The TITLE's label (red_label, #5153): `fabric-demo` when the fabric demo rode this run, so a
	# fabric-gate red neither dedups onto nor contests the base dimension's cell. E2E_FABRIC_DEMO is
	# the same value the T2 step hands the harness as ALETHIA_E2E_FABRIC_DEMO.
	local red_lbl
	# The three riders ride the same way (E2E_KEYLESS_DB / E2E_SECRETS_XACCT / E2E_XACCT_REGISTRY, each
	# the value the T2 step hands the harness): a rider-only failure contests no dimension cell.
	red_lbl="$(red_label "$dim" "${E2E_FABRIC_DEMO:-}" "${E2E_KEYLESS_DB:-}" "${E2E_SECRETS_XACCT:-}" "${E2E_XACCT_REGISTRY:-}")" || return $?

	# The coverage issue deliberately gets NO dimension suffix. It reports which clouds are unwired,
	# which is a property of the repo's gate variables and identical on both crons; suffixing it would
	# orphan the open issue and file a second one every Sunday.
	#
	# The title is NOT the dedup key — `cov_label` below is (#1958). The title carries the counts, so
	# it changes whenever coverage changes and could only ever be matched by a pattern; a pattern over
	# a mutable, human-editable field is not an identity. It was matched by an anchored regex until
	# #1720 was hand-edited from "clouds are not enabled" to "clouds is not enabled", at which point
	# the filer stopped finding it and would have filed a duplicate every night.
	local cov_title="e2e nightly: ${skip_n} of ${TOTAL} clouds are not enabled" s
	# The dedup IDENTITY. This filer is the only thing that applies it, and `gh issue list --label` is
	# served live rather than from the (lagging) search index — the two properties #1755 established
	# for the red filer. Declared here so the workflow reads ONE answer instead of retyping it.
	local cov_label="from:e2e-coverage"
	# The residual filer's IDENTITY label (#4620), declared beside the other one for the same reason:
	# the workflow reads ONE answer instead of retyping it. Unlike `cov_label` it is NOT the dedup
	# key — the residual title is stable per cloud, so the title is the key, exactly as on the red
	# path. A LABEL cannot be the key here anyway: one label cannot tell `aws` residual from `gcp`
	# residual, and this filer is required to keep one issue PER CLOUD.
	local residual_label="from:e2e-residual"
	{
		printf '%s\n\n' "Only **${enabled_n} of ${TOTAL}** nightly legs provision anything. The rest green-skip at the gate, so the run reports success while proving nothing for them."
		printf '%s\n\n' "Run: ${RUN_URL:-}"
		printf '%s\n' "| cloud | needs |"
		printf '%s\n' "|---|---|"
		for s in $skips; do
			case "$s" in
			hetzner) printf '%s\n' "| hetzner | \`HCLOUD_TOKEN\` (repo **secret**) |" ;;
			aws) printf '%s\n' "| aws | \`E2E_AWS_ROLE_ARN\` (repo variable) — from \`infra/aws-oidc\` |" ;;
			gcp) printf '%s\n' "| gcp | \`E2E_GCP_WIF_PROVIDER\` **and** \`E2E_GCP_SA_EMAIL\` — from \`infra/gcp-e2e\` |" ;;
			azure) printf '%s\n' "| azure | \`E2E_AZURE_CLIENT_ID\`, \`E2E_AZURE_TENANT_ID\`, \`E2E_AZURE_SUBSCRIPTION_ID\`, \`ALETHIA_E2E_AZURE_ADMIN_GROUP_OBJECT_ID\` — from \`infra/azure-e2e\` |" ;;
			alibaba) printf '%s\n' "| alibaba | \`E2E_ALIBABA_ROLE_ARN\` **and** \`E2E_ALIBABA_OIDC_PROVIDER_ARN\` — from \`infra/alibaba-e2e\` |" ;;
			civo) printf '%s\n' "| civo | \`CIVO_TOKEN\` (repo **secret**) — the Civo API key |" ;;
			# A cloud the catalog newly offers, before anyone wrote its row: still NAMED, never dropped.
			*) printf '%s\n' "| ${s} | its gate secret/var — see the gate \`case\` in \`.github/workflows/e2e-nightly.yml\` |" ;;
			esac
		done
		printf '\n%s\n' "Procedure (apply the stack → dispatch that cloud alone → kill-drill → set the gate var): \`docs/testing/e2e-nightly-enablement.md\`."
		printf '%s\n' "_Auto-maintained by the e2e-nightly rollup: refreshed while legs are inert, closed automatically at ${TOTAL}/${TOTAL}._"
	} >"$out/issue-body-coverage.md"

	local cloud title
	for cloud in $reds; do
		if [ "$cloud" = "matrix" ] && [ "$matrix_red" = "unattributed" ]; then
			# Distinct TITLE, because it is a distinct claim and the title is the dedup key. Filing
			# this one under the "no per-leg proof" title would re-open #2512's lie under a new number.
			title="e2e nightly: matrix RED (${red_lbl} · every leg PASSED)"
			printf '%s\n' "$title" >"$out/issue-red-${cloud}.title"
			{
				printf '%s\n\n' "The T2 real-cloud **${dim_label}** nightly matrix went **RED**, but every leg that ran left a proof bundle and every one of them says **PASS** (\`outcome: success\`):${passes}."
				printf '%s\n\n' "Run: ${RUN_URL:-}"
				printf '%s\n\n' "**This is the degraded path, and that is the finding.** A red job on a passing bundle is normally attributed to its cloud by reading that leg's JOB CONCLUSION from the run's jobs API — \`Capture proof\` is not the last step, so a leg can pass provisioning and still go red below it. Reaching this issue means that cross-check could not answer — one of exactly four things: no jobs payload was fetched, the payload is unreadable, it holds no job whose name ends \`(<cloud>)\`, or that job carries a null conclusion (still running). Nothing else reaches this issue."
				printf '%s\n' "So start with the rollup job's own log: if it warns that the existence cross-check is DEAD, the provision job was RENAMED and \`PROVISION_JOB_PREFIX\` in \`scripts/e2e/nightly-rollup.sh\` must follow it. Otherwise open the red matrix job and read its first failed step directly."
				printf '%s\n' "_Auto-created by the e2e-nightly rollup and deduped by title._"
			} >"$out/issue-red-${cloud}.md"
			continue
		fi
		if [ "$cloud" = "matrix" ] && [ -n "$matrix_red" ]; then
			title="e2e nightly: matrix RED (${red_lbl} · no per-leg proof)"
			printf '%s\n' "$title" >"$out/issue-red-${cloud}.title"
			{
				printf '%s\n\n' "The T2 real-cloud **${dim_label}** nightly matrix went **RED** without producing a per-leg proof bundle for any cloud, so no single cloud can be named."
				printf '%s\n\n' "Run: ${RUN_URL:-}"
				printf '%s\n\n' "Start from the run's job list: the leg that died is the one whose job is red. A leg that ran and left no bundle usually died before the \`always()\` proof capture."
				printf '%s\n' "This title is now reserved for legs that left NO bundle. A leg that left a PASSING bundle and then went red below the capture is filed against its own cloud as \`… RED (<dimension> · after proof capture)\` (#2512)."
				printf '%s\n' "_Auto-created by the e2e-nightly rollup and deduped by title._"
			} >"$out/issue-red-${cloud}.md"
			continue
		fi
		# A red BELOW the proof window is its own title, for two reasons that pull the same way.
		# It is a different failure with a different first move — the named step, not the deploy
		# spine — so collapsing it onto the provisioning red would dedup two unrelated causes onto
		# one issue, which is #1755's mistake in a new place. And it keeps the `(<dim> · …)` shape
		# that scripts/programme-rollup.mjs's openRedIssues regex parses, so the red still CONTESTS
		# this cloud's cell in the programme grid: the maintainer's ruling is that a ceiling is
		# still a FAIL, so a red job must not leave a cell reading "proven" (#2512).
		if in_list "$post_capture" "$cloud"; then
			title="e2e nightly: ${cloud} RED (${red_lbl} · after proof capture)"
			printf '%s\n' "$title" >"$out/issue-red-${cloud}.title"
			{
				printf '%s\n\n' "The T2 real-cloud nightly went **RED** for \`${cloud}\` on the **${dim_label}** dimension **after** the proof capture."
				printf '%s\n\n' "Run: ${RUN_URL:-}"
				printf '%s\n\n' "**Provisioning PASSED and the bundle proves it.** \`e2e-proof-${cloud}-${run_id}\` carries \`outcome: \"success\"\`, and the provisioning-parity ledger keeps its PASS row for this leg. \`Capture proof\` is not the last step of the job — \`Guaranteed teardown\` and the \`CLI-only demo bar\` run below it — so this red is real but it is NOT a provisioning failure. Do not start at the deploy spine."
				printf '%s\n\n' "Failing step(s), from the run's jobs API: **$(cat "$out/failed-steps-${cloud}.txt")**"
				printf '%s\n' "Until #2512 this state had no name: the leg was not in \`reds\`, so the matrix fallback fired and filed \`matrix RED (${dim_label} · no per-leg proof)\` — asserting no cloud had produced a bundle, in the same rollup job that read this bundle and ledgered its PASS."
				printf '%s\n' "_Auto-created by the e2e-nightly rollup and deduped by title — close it once \`${cloud}\` is green again._"
			} >"$out/issue-red-${cloud}.md"
			continue
		fi
		title="e2e nightly: ${cloud} RED (${red_lbl})"
		printf '%s\n' "$title" >"$out/issue-red-${cloud}.title"
		{
			printf '%s\n\n' "The T2 real-cloud nightly went **RED** for \`${cloud}\` on the **${dim_label}** dimension."
			printf '%s\n\n' "Run: ${RUN_URL:-}"
			if [ "$red_lbl" = "$FABRIC_RED_LABEL" ]; then
				printf '%s\n\n' "**The fabric demo (#845) rode this run**, so it is titled \`(${FABRIC_RED_LABEL})\` rather than \`(${dim_label})\` (#5153): a red here may be the fabric placement gate alone, with every **${dim_label}** assertion passing. Check the \`fabric-demo\` line of the bundle's VERDICT.txt and the test log before reading it as a ${dim_label} failure. This title contests no programme cell."
			elif [ "$red_lbl" != "$dim_label" ]; then
				printf '%s\n\n' "**A scenario rider rode this run** (\`${red_lbl}\`: keyless_db, secrets_xacct and/or xacct_registry, or several scenarios at once), so it is titled \`(${red_lbl})\` rather than \`(${dim_label})\`: a red here may be the rider's layer alone, with every **${dim_label}** assertion passing. Read the test log for the rider's own lines before reading it as a ${dim_label} failure. This title contests no programme cell."
			fi
			case "$dim" in
			full) printf '%s\n\n' "The full bar runs on a \`workflow_dispatch\` with \`full_bar: true\` (no cron schedules it — the weekly one was removed as unpriced on four of five clouds, #2385) with \`ALETHIA_E2E_MAX_CONFIG=1\` + \`ALETHIA_E2E_ALL_ADDONS=1\` — it provisions the whole 11-kind surface, so it fails at stages the floor never reaches. Do NOT read it as the floor re-running." ;;
			*) printf '%s\n\n' "The floor is the nightly \`17 3 * * *\` smoke — base provision + ArgoCD Healthy+Synced. It never provisions the max-config surface, so a full-bar failure is a separate issue with a separate title." ;;
			esac
			case " $job_no_summary " in
			*" $cloud "*)
				printf '%s\n\n' "This cloud's matrix job existed but produced no readable \`provision-summary.json\`, so there is no explicit PASS, FAIL, or SKIP verdict to quote. It is reported as FAIL rather than inferred to be unwired."
				;;
			esac
			case " $died_early " in
			*" $cloud "*)
				printf '%s\n\n' "**This leg died before the harness started.** Its gate was ON, but a setup step (credentials, CLI install) failed, so every later step green-skipped and the \`always()\` capture wrote \`outcome: \"skipped\"\` from the normal capture path — NOT the \`gate-<run>-<attempt>\` proof the gate-off branch writes. Start from the run's job log at the FIRST red step, not at the deploy spine: nothing was provisioned. Until #1922 this was rendered as \`SKIP — gate off\` and no red was filed at all."
				;;
			esac
			printf '%s\n' "See the run's step-summary rollup + the \`e2e-proof-${cloud}-${run_id}\` artifact for the failing stage (deploy stage / cost / leak / stale sweep)."
			printf '%s\n' "_Auto-created by the e2e-nightly rollup and deduped by title — close it once \`${cloud}\` is green again._"
		} >"$out/issue-red-${cloud}.md"
	done

	# ── RESIDUAL issue bodies (#4620). ONE PER CLOUD, and only on RESIDUAL. ──────────────────────
	#
	# #4398 delivered the MEASUREMENT and the orthogonality but not the filing: a confirmed billing
	# leak surfaced in exactly one block of one step summary, on a run nobody necessarily opens.
	# `grep -rn RESIDUAL .github/` returned two hits and both were comments. The producer was right;
	# the consumer did not exist.
	#
	# THE TITLE IS THE DEDUP KEY, and it must not be able to collide with the red filer's
	# `e2e nightly: <cloud> RED (<dimension>)`. A residual finding is NOT a provisioning red — that
	# is the whole orthogonality #2330 established and #4398 kept — so deduping the two onto one
	# issue would file a cleanup defect under a provisioning title, which is the exact reading error
	# this axis exists to prevent. Hence a distinct, unmistakable stem.
	#
	# It carries NO DIMENSION, unlike the red title, and that is the deliberate opposite choice from
	# #1755. The dimension belongs in a red title because the floor and the full bar fail at
	# different stages and want different first moves. Money does not have a dimension: a disk left
	# standing by the floor run and one left by the full bar are the same disk, costing the same, and
	# want the same action. Suffixing it would file two issues about one account.
	#
	# WHY ONLY RESIDUAL. The other two keys are deliberately NOT filed here, and each for its own
	# reason rather than one blanket rule:
	#   · TEARDOWN_UNVERIFIABLE means nobody could LOOK. Real, but noisier by construction — a
	#     systematically timing-out probe files every night, which is the always-red mode
	#     scripts/e2e/lib/sweep-probe.sh's own header warns turns a signal into noise. It is
	#     annotated loudly in the workflow instead, until the first nightlies show the rate.
	#   · TEARDOWN_UNMEASURED is the transitional state of EVERY leg until the verification step is
	#     live on the default branch, so filing on it today files five issues a night that say
	#     nothing about any cloud.
	# Both stay visible in the step summary, which already renders them as their own banners.
	local residual_title receipt reason unver scope measured_at env_handle
	env_handle="${RUN_ID:-<run_id>}-${RUN_ATTEMPT:-<attempt>}"
	for cloud in $residual; do
		residual_title="e2e nightly: ${cloud} RESIDUAL — cloud resources still billing after teardown"
		printf '%s\n' "$residual_title" >"$out/issue-residual-${cloud}.title"
		# Only `.reason` and `.unverifiable[]` are quoted. `.unverifiable_detail[]` carries up to 200
		# characters of VERBATIM provider-CLI stderr per type and is the field probe_withhold_detail
		# exists to be able to drop — an issue body is even more public than the artifact, and #1854
		# is what a verbatim republish from this workflow costs.
		receipt="$(teardown_receipt_path "$cloud" RESIDUAL)"
		reason="" unver="" scope="" measured_at=""
		if [ -n "$receipt" ]; then
			reason="$(jq -r '.reason // ""' "$receipt" 2>/dev/null || echo "")"
			unver="$(jq -r '(.unverifiable // []) | join(", ")' "$receipt" 2>/dev/null || echo "")"
			scope="$(jq -r '.scope // ""' "$receipt" 2>/dev/null || echo "")"
			measured_at="$(jq -r '.measured_at // ""' "$receipt" 2>/dev/null || echo "")"
		fi
		{
			printf '%s\n\n' "The scope-locked re-list that ran **after** \`${cloud}\`'s teardown STILL LISTED resources for this run. This is a measurement, not an inference: the cloud was asked once the sweep had finished and answered that something is there. **It is billing now.**"
			printf '%s\n\n' "Run: ${RUN_URL:-}"
			printf '%s\n' "**The receipt's own words** — \`teardown-verify.json\`, in the \`e2e-teardown-verify-${cloud}-${run_id}\` artifact:"
			printf '\n%s\n' "| field | value |"
			printf '%s\n' "|---|---|"
			printf '%s\n' "| verdict | \`RESIDUAL\` |"
			printf '%s\n' "| scope | ${scope:+\`}${scope:-_the receipt could not be read_}${scope:+\`} |"
			printf '%s\n' "| reason | ${reason:-_the receipt could not be read_} |"
			printf '%s\n' "| probes that could not answer | ${unver:+\`}${unver:-_none — every probe answered_}${unver:+\`} |"
			printf '%s\n\n' "| measured at | ${measured_at:-_unknown_} |"
			if [ -z "$receipt" ]; then
				printf '%s\n\n' "_No receipt file was readable in this rollup's proof tree, so the fields above are blank. The verdict itself is not in doubt — it is what put this leg on the RESIDUAL list — but open the artifact for the detail._"
			fi
			printf '%s\n\n' "**To sweep now.** Stay scope-locked; never widen it to an account-wide purge:"
			printf '%s\n' '```'
			printf '%s\n' "ALETHIA_E2E_ENV=${env_handle} ALETHIA_E2E_PROJECT=alethia-nl ALETHIA_E2E_REGION=<region> ./scripts/e2e/$(cleanup_script_for "$cloud")"
			printf '%s\n\n' '```'
			printf '%s\n\n' "\`<region>\` is this run's region — the leg's own \`T2 cluster for this run: …\` notice names it. Reclaiming otherwise stays \`e2e-orphan-reaper.yml\`'s job, out of band: two things that both delete are two things that can disagree."
			printf '%s\n\n' "**This is NOT a provisioning red, and the leg's verdict is untouched.** \"Provisioning worked\" and \"the account is clean\" are two claims about two different things — the reason the teardown axis has been orthogonal since #2330 — so this issue exists precisely so a cleanup defect is never read as a provisioning one. The leg may well be green; that says nothing about this."
			printf '%s\n' "_Auto-created by the e2e-nightly rollup, deduped by title, and carrying \`${residual_label}\` as this filer's identity. Close it once the account is confirmed empty._"
		} >"$out/issue-residual-${cloud}.md"
	done

	# ── The imager leak issue body (#5645). ONE issue for the account, deduped by TITLE: the servers
	#    are unattributable, so there is no cloud-or-run identity finer than "hetzner" to key on, and
	#    the workflow refreshes the open issue's body each night so its list and ages stay current.
	if [ -n "${imager_leaks// /}" ]; then
		printf '%s\n' "e2e nightly: hetzner LEAK — hcloud-upload-image server(s) still billing" >"$out/issue-imager-leak.title"
		{
			printf '%s\n\n' "The hetzner post-teardown re-list found unlabelled \`hcloud-upload-image-*\` server(s) at least **${IMAGER_LEAK_MIN_AGE_HOURS}h** old. The hcloud-talos/imager provider boots one per image build and normally deletes it within minutes; one this old has outlived its build. **A stopped server still bills.**"
			printf '%s\n\n' "Run: ${RUN_URL:-}"
			imager_leak_table "$imager_rows"
			printf '\n%s\n\n' "**Created** is the API's own creation time — the earliest moment any nightly could have seen it, not the id of the first nightly that did. **Age** is measured against the receipt's \`measured_at\` in the \`e2e-teardown-verify-hetzner-${run_id}\` artifact."
			printf '%s\n\n' "**Why nothing deleted it.** It carries no label, so no scope-locked sweep can tie it to a run (#2463), and the hcloud account is shared with prod. Deleting by age is a maintainer decision, not something this pipeline does. Confirm no image build is in flight, then: \`hcloud server delete <id>\` (and the matching \`hcloud-upload-image-*\` ssh-key)."
			printf '%s\n' "_Auto-created by the e2e-nightly rollup, deduped by title, and refreshed each night while a leak persists. Close it once the account is confirmed empty of them._"
		} >"$out/issue-imager-leak.md"
	fi

	# Shell-quoted so the workflow can `.` this file: every value here is a space-separated list or
	# a sentence, and an unquoted `SKIPS=hetzner aws gcp …` sources as a COMMAND (it ran the real
	# aws CLI the first time this was written).
	{
		echo "REDS='${reds# }'"
		echo "SKIPS='${skips# }'"
		echo "JOB_NO_SUMMARY='${job_no_summary# }'"
		# Legs whose gate was ON but which died before the harness (#1922). A subset of REDS —
		# exported separately so the ledger/notification steps can name the failure mode.
		echo "DIED_EARLY='${died_early# }'"
		# Legs that PROVISIONED fine and then went red below `Capture proof` (#2512). A subset of
		# REDS, and the one red category whose parity-ledger row is PASS — exported so a downstream
		# consumer can tell the two apart instead of re-deriving it from a job list it does not hold.
		echo "POST_CAPTURE='${post_capture# }'"
		# Legs that failed on cloud capacity (#9543). NOT a subset of REDS: no issue is filed for them.
		echo "CAPACITY='${capacity# }'"
		# `<cloud>=<region>` per capacity leg, for the capacity-retry step (one retry, other region).
		echo "CAPACITY_REGIONS='${capacity_regions# }'"
		# FAILs under an unexpired quarantine entry. NOT a subset of REDS: no red issue is filed.
		echo "QUARANTINED='${quarantined# }'"
		# Legs the change gate carried rather than ran. NOT a subset of REDS or SKIPS.
		echo "CARRIED='${carried# }'"
		# Legs cancelled before they wrote a summary (#9988). NOT a subset of REDS: no issue is filed.
		echo "CANCELLED='${cancelled# }'"
		# Legs whose cloud sweep reached NO conclusion — resources may still be billing (#2330).
		# Orthogonal to REDS on purpose: a green leg can be UNSWEPT (its teardown was killed) and a
		# red one can be clean (it never provisioned). Exported so the notification step can say
		# "go and look" without re-deriving it.
		echo "UNSWEPT='${unswept# }'"
		# The post-teardown cloud measurement (#4398), three keys because they are three asks. None
		# of them feeds REDS: a residual finding is loud, and it is not a provisioning verdict.
		echo "RESIDUAL='${residual# }'"
		echo "TEARDOWN_UNVERIFIABLE='${td_unverifiable# }'"
		echo "TEARDOWN_UNMEASURED='${td_unmeasured# }'"
		# The residual filer's identity label (#4620) — read by the workflow, never retyped there.
		echo "RESIDUAL_LABEL='${residual_label}'"
		echo "ENABLED_N='${enabled_n}'"
		echo "SKIP_N='${skip_n}'"
		echo "TOTAL='${TOTAL}'"
		echo "COV_TITLE='${cov_title}'"
		echo "COV_LABEL='${cov_label}'"
		# Exported so the ledger step downstream consumes THIS answer instead of re-deriving the
		# dimension from the trigger a third time (#1755).
		echo "DIMENSION='${dim}'"
		echo "DIMENSION_LABEL='${dim_label}'"
		# Unlabelled imager upload servers old enough to be leaks (#5645). Ids only — orthogonal to
		# REDS and to RESIDUAL, which is a claim about THIS run's labelled resources.
		echo "IMAGER_LEAKS='${imager_leaks# }'"
	} >"$out/state.env"

	# The per-cloud leg status, machine-readable (#9249). B9 counts "green on every offered cloud" over
	# the last 7 scheduled runs, and summary.md is prose: this is the same table as data. A matrix red
	# with no attributable leg (`matrix_red`) is carried so a reader cannot mistake it for all-PASS.
	printf '%s' "$verdict_rows" | jq -R -s -c \
		--arg run_id "$run_id" --arg run_attempt "${RUN_ATTEMPT:-}" --arg dimension "$dim" \
		--arg scored "$PROVIDERS" --arg matrix_red "$matrix_red" --arg residual "$residual" '
		# `outcome` is the four-class reading (management/research/2026-12-22-iac-e2e-testing-strategy.md
		# §3.1): CAPACITY is INCONCLUSIVE (nothing proven, nothing broken). `leak` is the orthogonal
		# teardown axis: the post-teardown re-list found this run'"'"'s resources still standing.
		($residual | split(" ") | map(select(. != ""))) as $leaks |
		{schema_version: 1, run_id: $run_id, run_attempt: $run_attempt, dimension: $dimension,
		 scored: ($scored | split(" ") | map(select(. != ""))),
		 matrix_red: ($matrix_red != ""),
		 legs: [split("\n")[] | select(. != "") | split("\t")
		   | {cloud: .[0], status: .[1], scored: (.[2] == "true"),
		      outcome: ({"PASS": "PASS", "FAIL": "FAIL", "CAPACITY": "INCONCLUSIVE", "CANCELLED": "INCONCLUSIVE", "QUARANTINED": "QUARANTINED", "SKIP": "SKIP"}[.[1]] // "FAIL"),
		      leak: (.[0] as $c | $leaks | index($c) != null)}]}' \
		>"$out/verdicts.json"

	echo "coverage:${enabled_n}/${TOTAL} dimension:${dim} reds:${reds:-<none>} skips:${skips:-<none>}"
}

# ── self-test ──────────────────────────────────────────────────────────────────────────────────
# Every case below is a bug that HAPPENED or is one layout change away from happening. They run
# offline against synthetic trees: no network, no gh, no token.

# write_summary — a bundle from the NORMAL capture path (demos/proofs/capture-proof.sh). It always
# carries `deploy_stage`, whatever the outcome; that is what makes it distinguishable from the
# gate-off bundle below. Callers pass a timestamp-shaped dir, as the real capture does.
write_summary() { # <dir> <provider> <run_tag> <outcome> [deploy_stage]
	mkdir -p "$1"
	cat >"$1/provision-summary.json" <<EOF
{ "provider": "$2", "run_tag": "$3", "outcome": "$4", "deploy_stage": "${5:-applied}",
  "region": "eu-x", "cluster": "c", "git_sha": "deadbeef", "captured_at": "2026-08-04T00:00:00Z",
  "verdict": "$2: verdict for $3" }
EOF
}

# write_gate_off — byte-for-byte the contract of e2e-nightly.yml's `Record gate-off proof` step:
# the run-scoped `gate-<run_id>-<attempt>` directory and the four-field payload with NO
# deploy_stage. The fixture constructs the directory itself so a drift in that literal shows up
# here, in the tests, rather than as a silently-swallowed red on a real night.
# write_gate_off_downloaded — the same bundle as actions/download-artifact leaves it on a real
# night: extracted to `e2e-proof-<provider>-<run_id>/`, carrying the emitter's `emitted_by` stamp
# (e2e-nightly.yml writes it). This is the layout that read as a red before #9284.
write_gate_off_downloaded() { # <proofs-root> <provider> <run_id> <attempt>
	local d="$1/e2e-proof-$2-$3"
	mkdir -p "$d"
	printf '{ "provider": "%s", "run_tag": "nightly-%s-%s", "outcome": "skipped", "emitted_by": "gate-off",\n  "verdict": "%s: SKIPPED — gate off, no secret/var wired" }\n' \
		"$2" "$3" "$4" "$2" >"$d/provision-summary.json"
}

write_gate_off() { # <proofs-root> <provider> <run_id> <attempt>
	local d="$1/$2/gate-$3-$4"
	mkdir -p "$d"
	cat >"$d/provision-summary.json" <<EOF
{ "provider": "$2", "run_tag": "nightly-$3-$4", "outcome": "skipped",
  "verdict": "$2: SKIPPED — gate off, no secret/var wired" }
EOF
}

# write_jobs <file> <spec...> — each spec is `<provider>` or `<provider>=<conclusion>`; a bare
# provider keeps the historical `failure`.
#
# The conclusion is a PARAMETER now because the derivation READS it (#2512): a leg whose bundle says
# PASS is red iff its job conclusion is `failure`. While nothing consumed it, every fixture here
# stamped `failure` on every job — including the all-green one — and that was invisible. It is not
# invisible any more, and a fixture whose job conclusion contradicts its own bundle is not a fixture
# of anything real.
write_jobs() { # <file> <provider[=conclusion]...>
	local f="$1" spec p concl names=""
	shift
	for spec in "$@"; do
		p="${spec%%=*}"
		concl="failure"
		[ "$spec" = "$p" ] || concl="${spec#*=}"
		names="${names}{\"name\":\"Provision + verify + teardown (real cloud) (${p})\",\"conclusion\":\"${concl}\"},"
	done
	printf '{"jobs":[%s{"name":"Nightly verdict rollup (5-cloud table + dedup issue)","conclusion":"success"}]}\n' "$names" >"$f"
}

# write_jobs_post_capture — a jobs payload for ONE leg, carrying the REAL step spine of a provision
# job: the harness, then `Capture proof`, then `Guaranteed teardown`, then whatever runs below the
# capture. Any step names passed after the job conclusion are appended with `conclusion: failure`.
#
# This reproduces run 32816061207 exactly (verified against the API): steps 31 `T2 — real runner
# provisions a real cloud cluster` success, 33 `Capture proof` success, 38 `Guaranteed teardown`
# success, 39 `CLI-only demo bar` FAILURE — job conclusion `failure`, bundle `outcome: success`.
# Runs 32878485034 / 32883521925 / 32886071207 produced the same shape on hetzner.
#
# The JOB CONCLUSION is a parameter so the two directions can be pinned by fixtures that differ in
# NOTHING ELSE: pass `failure` and the leg must be red, pass `success` and it must stay green. The
# teardown step is `success` on purpose — it keeps #2330's UNSWEPT axis quiet so these cases assert
# the #2512 behaviour and not a second signal riding along.
write_jobs_post_capture() { # <file> <provider> <job-conclusion> [failed-step-name...]
	local f="$1" p="$2" job_concl="$3" s extra=""
	shift 3
	for s in "$@"; do
		extra="${extra},{\"name\":\"${s}\",\"conclusion\":\"failure\"}"
	done
	printf '{"jobs":[{"name":"Provision + verify + teardown (real cloud) (%s)","conclusion":"%s","steps":[{"name":"T2 — real runner provisions a real cloud cluster","conclusion":"success"},{"name":"Capture proof (scrubbed bundle + step-summary verdict)","conclusion":"success"},{"name":"Guaranteed teardown (scope-locked cloud sweep)","conclusion":"success"}%s]},{"name":"Nightly verdict rollup (5-cloud table + dedup issue)","conclusion":"success"}]}\n' \
		"$p" "$job_concl" "$extra" >"$f"
}

# write_jobs_steps — a jobs payload carrying the teardown STEP, which is what #2330 reads. The
# third argument is the step's conclusion; pass `null` for the fingerprint of a worker killed
# mid-step (the runner never finishes uploading a conclusion), or omit the step entirely with
# `none` to prove teardown_outcome reports `unknown` rather than inventing `done`.
#
# The fourth argument is the JOB's conclusion (default `failure`), a parameter for the same reason
# write_jobs's is (#2512): T5 pairs a `success` bundle with this payload, and while the job
# conclusion was an unread constant that fixture could stamp `failure` on a green leg and nobody
# noticed. It is read now, so the fixture has to mean it.
write_jobs_steps() { # <file> <provider> <teardown-conclusion|null|none> [job-conclusion]
	local f="$1" p="$2" concl="$3" job_concl="${4:-failure}" steps=""
	case "$concl" in
	none) steps="" ;;
	null) steps='{"name":"Guaranteed teardown (scope-locked cloud sweep)","conclusion":null},' ;;
	*) steps="{\"name\":\"Guaranteed teardown (scope-locked cloud sweep)\",\"conclusion\":\"${concl}\"}," ;;
	esac
	printf '{"jobs":[{"name":"Provision + verify + teardown (real cloud) (%s)","conclusion":"%s","steps":[%s{"name":"Checkout","conclusion":"success"}]},{"name":"Nightly verdict rollup (5-cloud table + dedup issue)","conclusion":"success"}]}\n' \
		"$p" "$job_concl" "$steps" >"$f"
}

run_self_test() {
	local fails=0 tmp
	tmp="$(mktemp -d)"
	trap 'rm -rf "$tmp"' EXIT
	_a() { if [ "$1" = "$2" ]; then echo "ok   - $3"; else
		echo "FAIL - $3: want '$1' got '$2'" >&2
		fails=$((fails + 1))
	fi; }

	# write_catalog <file> <slug=availability...> — a fixture catalog in the real file's two-half
	# shape: `.providers[]` (provisionable, in argument order) and `.live.providers.<slug>`.
	write_catalog() {
		local f="$1" spec slug av provs="" live=""
		shift
		for spec in "$@"; do
			slug="${spec%%=*}" av="${spec#*=}"
			provs="${provs}{\"slug\":\"${slug}\"},"
			live="${live}\"${slug}\":{\"slug\":\"${slug}\",\"availability\":\"${av}\"},"
		done
		printf '{"version":1,"providers":[%s],"live":{"providers":{%s}}}\n' "${provs%,}" "${live%,}" >"$f"
	}

	# THE HISTORICAL WORLD. Every case below #6959 was written when the scored set was the literal
	# "hetzner aws gcp azure alibaba", and their expectations name that set in that order. They are
	# about discovery and classification, not about which clouds are offered — so they run against a
	# FIXTURE catalog offering exactly those five, and the catalog-derivation cases further down
	# change the catalog and nothing else. The real catalog is pinned separately (C0).
	local five_catalog="$tmp/catalog-five.json"
	write_catalog "$five_catalog" hetzner=available aws=available gcp=available azure=available alibaba=available

	# Runs one derivation in an isolated dir and echoes "<reds>|<skips>|<enabled_n>".
	_derive() { # <case-dir>
		local d="$1" out="$1/out"
		rm -rf "$out"
		(
			CATALOG="${CASE_CATALOG:-$five_catalog}" \
			PROOFS_DIR="$d/proofs" OUT_DIR="$out" JOBS_JSON="$d/jobs.json" \
				RUN_ID="${CASE_RUN_ID:-777}" RUN_ATTEMPT="${CASE_RUN_ATTEMPT:-1}" \
				MATRIX_RESULT="${CASE_MATRIX:-failure}" RUN_URL="http://x" \
				E2E_DIMENSION="${CASE_DIMENSION:-floor}" \
				derive >/dev/null 2>&1
		)
		# shellcheck disable=SC1091
		. "$out/state.env"
		# Generated by derive() immediately above and loaded from state.env.
		# shellcheck disable=SC2153
		printf '%s|%s|%s' "$REDS" "$SKIPS" "$ENABLED_N"
	}

	# 1. FLAT layout — the shape run 30341785056 actually produced: the bundle sits at the root of
	#    `proofs`, with no per-artifact directory. This is the case that fails on the old code.
	local c="$tmp/flat"
	write_summary "$c/proofs/2026-07-28T084732Z" aws "nightly-777-1" failure
	write_jobs "$c/jobs.json" aws
	_a "aws|hetzner gcp azure alibaba|1" "$(_derive "$c")" "flat layout: a red aws leg is FAIL, not SKIP (#1613)"
	# …and the detail must come from the BUNDLE, not from the ran-but-no-proof fallback. Without this
	# the job cross-check alone would satisfy the assertion above and discovery could rot unnoticed.
	_a "aws: verdict for nightly-777-1" \
		"$(sed -n 's/^| aws | FAIL | \(.*\) |$/\1/p' "$c/out/summary.md")" "flat layout: the verdict is READ FROM the bundle, not inferred"

	# 2. PER-ARTIFACT SUBDIRECTORY — the layout the old code assumed. Both must yield one answer,
	#    which is the point of not keying on the path at all.
	c="$tmp/nested"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-07-28T084732Z" aws "nightly-777-1" failure
	write_jobs "$c/jobs.json" aws
	_a "aws|hetzner gcp azure alibaba|1" "$(_derive "$c")" "nested layout: same verdict as flat"

	# 3. STALE HISTORY — `demos/proofs/<provider>/` is checked in, so an artifact carries older
	#    bundles (the real aws artifact held one from six days earlier). A bundle from another run
	#    must be invisible, or we would publish a stale verdict as this run's proof.
	c="$tmp/stale"
	write_summary "$c/proofs/20260722T164107Z" aws "nightly-111-1" success
	write_jobs "$c/jobs.json" aws
	_a "aws|hetzner gcp azure alibaba|1" "$(_derive "$c")" "stale bundle from another run is ignored (its PASS must not leak in)"

	# 4. RAN, NO SUMMARY — a job conclusion exists, no readable bundle. FAIL, never SKIP.
	c="$tmp/noproof"
	mkdir -p "$c/proofs"
	write_jobs "$c/jobs.json" gcp
	_a "gcp|hetzner aws azure alibaba|1" "$(_derive "$c")" "ran but left no proof ⇒ FAIL, never 'not enabled'"

	# 5. EXPLICIT GATE-OFF — the matrix jobs exist, but every leg emitted the structured SKIP
	# summary written by the workflow. Job existence must not turn those inert legs red (#1683).
	c="$tmp/gateoff"
	for p in hetzner aws gcp azure alibaba; do
		write_gate_off "$c/proofs" "$p" 777 1
	done
	# A gate-off leg's job really does exit 0 — it records the skip proof and stops — so the fixture
	# says `success`. It would pass either way (a gate-off leg never reaches the conclusion read),
	# and that is precisely why it is worth writing down: the reason this case is green must be the
	# gate-off discriminator, not a job conclusion that happens not to be consulted.
	write_jobs "$c/jobs.json" hetzner=success aws=success gcp=success azure=success alibaba=success
	_a "|hetzner aws gcp azure alibaba|0" "$(CASE_MATRIX=success _derive "$c")" \
		"explicit gate-off summaries stay SKIP even though all matrix jobs exist (#1683)"
	_a "0" "$(wc -l <"$c/out/ledger.tsv" | tr -d ' ')" "gate-off legs do not enter the execution ledger"
	_a "hetzner=SKIP aws=SKIP gcp=SKIP azure=SKIP alibaba=SKIP" \
		"$(jq -r '[.legs[] | "\(.cloud)=\(.status)"] | join(" ")' "$c/out/verdicts.json")" \
		"verdicts.json carries every leg's SKIP — a gate-off leg is not green (#9249)"

	# 5b. verdicts.json IS THE TABLE AS DATA (#9249). One red leg among passes: B9 reads this file to
	#     count green runs, so a FAIL must reach it as FAIL on its own cloud and nowhere else.
	c="$tmp/verdicts"
	for p in hetzner aws gcp azure alibaba; do write_summary "$c/proofs/$p/stamp" "$p" "nightly-777-1" success; done
	write_summary "$c/proofs/gcp/stamp" gcp "nightly-777-1" failure
	write_jobs "$c/jobs.json" hetzner=success aws=success gcp=failure azure=success alibaba=success
	_derive "$c" >/dev/null
	_a "hetzner=PASS aws=PASS gcp=FAIL azure=PASS alibaba=PASS" \
		"$(jq -r '[.legs[] | "\(.cloud)=\(.status)"] | join(" ")' "$c/out/verdicts.json")" \
		"verdicts.json: one FAIL among passes lands on its own cloud"
	_a "1|777|1|floor|hetzner aws gcp azure alibaba|false" \
		"$(jq -r '[.schema_version, .run_id, .run_attempt, .dimension, (.scored | join(" ")), .matrix_red] | map(tostring) | join("|")' "$c/out/verdicts.json")" \
		"verdicts.json: names its run, attempt, dimension and the scored set"

	# 6. SINGLE-PROVIDER DISPATCH — the shape EVERY `workflow_dispatch` produces, and the reason the
	#    standing coverage issue is refreshed from `schedule` only (see e2e-nightly.yml's filer).
	#
	#    A dispatch derives its matrix from the `provider` input, which is a single choice with no
	#    "all" option. So four clouds have no matrix job, `job_exists` correctly says `no`, and with
	#    no bundle either they fall to the final `else` → SKIP. That is CORRECT of this function —
	#    it is reporting what this run observed — and it is exactly why the aggregate must not be
	#    published: SKIP_N is 4 on every dispatch no matter what the gates say.
	#
	#    Pinned here rather than left as prose because the count is derived, not written down: if a
	#    future change ever made an undispatched cloud read as something other than SKIP, the
	#    workflow-side guard would be defending against a shape that no longer occurs, and nobody
	#    would find out from reading either file alone.
	c="$tmp/dispatch"
	write_summary "$c/proofs/20260811T090000Z" aws "nightly-777-1" success
	write_jobs "$c/jobs.json" aws=success
	_a "|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=success _derive "$c")" \
		"a single-provider dispatch counts the four UNDISPATCHED clouds as SKIP — so the 5-cloud coverage aggregate is unknowable from it"
	_a "1" "$(wc -l <"$c/out/ledger.tsv" | tr -d ' ')" "a dispatch ledgers ONLY the cloud it ran (the other four leave no row to mislead)"

	# ── #1922 — `outcome: skipped` is TWO states and only one of them is inert. ────────────────────
	# All five states a leg can be in, each as its own fixture. Before the provenance check every
	# `skipped` bundle became a SKIP row, so state (2) filed NO red: on run 30882660761 alibaba's
	# gate was ON — E2E_ALIBABA_ROLE_ARN *and* E2E_ALIBABA_OIDC_PROVIDER_ARN have been set since
	# 2026-08-03 — and `Configure Alibaba credentials (RAM OIDC)` died with `400 MissingTimestamp`.
	# Only (2) changes behaviour; (1)(3)(4)(5) are pins that must hold in BOTH directions, because a
	# fix that reds a genuinely inert leg files a false red every single night.
	_state() { sed -n "s/^$2='\(.*\)'\$/\1/p" "$1/state.env"; } # read state.env without clobbering $REDS

	# (1) GATE OFF ⇒ SKIP. Byte-for-byte the bundle `Record gate-off proof` writes.
	c="$tmp/s1-gate-off"
	write_gate_off "$c/proofs" alibaba 777 1
	write_jobs "$c/jobs.json" alibaba
	_a "|hetzner aws gcp azure alibaba|0" "$(CASE_MATRIX=success _derive "$c")" \
		"(1) gate off ⇒ SKIP — the fix must NOT red an inert leg"

	# (1b) GATE OFF, AS DOWNLOADED ⇒ SKIP (#9284). actions/download-artifact extracts the bundle to
	#      `e2e-proof-<provider>-<run_id>/`, not `gate-<run>-<attempt>/`; the emitter's
	#      `emitted_by: "gate-off"` stamp is what proves it. Before #9284 this read as a red.
	c="$tmp/s1b-gate-off-downloaded"
	write_gate_off_downloaded "$c/proofs" alibaba 777 1
	write_jobs "$c/jobs.json" alibaba
	_a "|hetzner aws gcp azure alibaba|0" "$(CASE_MATRIX=success _derive "$c")" \
		"(1b) gate off, downloaded layout ⇒ SKIP, not a nightly red issue (#9284)"

	# (2) DIED BEFORE THE HARNESS ⇒ FAIL. The alibaba shape exactly: the capture path's bundle
	#     (timestamp dir, `deploy_stage` present) carrying the failed setup step's `skipped`.
	c="$tmp/s2-died-early"
	write_summary "$c/proofs/e2e-proof-alibaba-777/2026-08-03T031545Z" alibaba "nightly-777-1" skipped queued
	write_jobs "$c/jobs.json" alibaba
	_a "alibaba|hetzner aws gcp azure|1" "$(CASE_MATRIX=success _derive "$c")" \
		"(2) gate ON, died before the harness ⇒ FAIL, not a gate-off SKIP (#1922)"
	_a "e2e nightly: alibaba RED (floor)" "$(cat "$tmp/s2-died-early/out/issue-red-alibaba.title")" \
		"(2) a red issue is filed for it at all — on 30882660761 none was, it was found by hand"
	_a "1" "$(grep -c 'died before the harness started' "$tmp/s2-died-early/out/issue-red-alibaba.md")" \
		"(2) the red body names the failure mode instead of pointing at the deploy spine"
	_a "1" "$(wc -l <"$tmp/s2-died-early/out/ledger.tsv" | tr -d ' ')" \
		"(2) the died-early leg enters the execution ledger like any other red"
	_a "alibaba" "$(_state "$tmp/s2-died-early/out" DIED_EARLY)" \
		"(2) state.env names the died-early legs for the downstream steps"
	# The coverage issue is the second casualty: #1720 was auto-refreshed with a body claiming
	# E2E_ALIBABA_ROLE_ARN is unset, and the run's own coverage line said 3/5 where the truth was 4/5.
	_a "e2e nightly: 4 of 5 clouds are not enabled" "$(_state "$tmp/s2-died-early/out" COV_TITLE)" \
		"(2) the coverage issue no longer counts a WIRED cloud as unwired (#1720's false body)"

	# (3) SUCCESS ⇒ PASS.
	c="$tmp/s3-success"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-08-03T031545Z" aws "nightly-777-1" success argocd-ready
	write_jobs "$c/jobs.json" aws=success
	_a "|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=success _derive "$c")" "(3) success ⇒ PASS"

	# (4) EXPLICIT FAILURE ⇒ FAIL.
	c="$tmp/s4-failure"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-08-03T031545Z" aws "nightly-777-1" failure applying
	write_jobs "$c/jobs.json" aws
	_a "aws|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=success _derive "$c")" "(4) explicit failure ⇒ FAIL"

	# (5) JOB EXISTS, NO READABLE SUMMARY ⇒ FAIL. Already true today; pinned so it stays.
	c="$tmp/s5-no-summary"
	mkdir -p "$c/proofs"
	write_jobs "$c/jobs.json" aws
	_a "aws|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=success _derive "$c")" \
		"(5) job exists but no readable summary ⇒ FAIL"

	# ── The discriminator MIRRORS EVERY CONDITION of the gate-off emitter (#1831), and anything it
	#    cannot prove inert is FAIL. Each fixture below breaks exactly ONE of those conditions. ──
	# 5d-i. The directory names a DIFFERENT run. The bundle claims this run in its run_tag, so
	#       run-scoping alone would accept it; only the dir literal catches the mismatch.
	c="$tmp/gate-dir-wrong-run"
	mkdir -p "$c/proofs/alibaba/gate-999-1"
	cat >"$c/proofs/alibaba/gate-999-1/provision-summary.json" <<-'EOF'
		{ "provider": "alibaba", "run_tag": "nightly-777-1", "outcome": "skipped",
		  "verdict": "alibaba: SKIPPED — gate off, no secret/var wired" }
	EOF
	write_jobs "$c/jobs.json" alibaba
	_a "alibaba|hetzner aws gcp azure|1" "$(CASE_MATRIX=success _derive "$c")" \
		"a gate-shaped dir naming ANOTHER run is not provably inert ⇒ FAIL"

	# 5d-ii. Right directory, but the payload is a real capture (`deploy_stage` present). The
	#        gate-off step never writes that field, so this cannot be its output.
	c="$tmp/gate-dir-real-payload"
	write_summary "$c/proofs/alibaba/gate-777-1" alibaba "nightly-777-1" skipped queued
	write_jobs "$c/jobs.json" alibaba
	_a "alibaba|hetzner aws gcp azure|1" "$(CASE_MATRIX=success _derive "$c")" \
		"a capture-path payload in a gate-* dir is not provably inert ⇒ FAIL"

	# 5d-iii. The ATTEMPT is read from the bundle's own run_tag, not assumed to be 1 — a re-run
	#         writes gate-<run>-2 and must still be inert.
	c="$tmp/gate-attempt-2"
	write_gate_off "$c/proofs" alibaba 777 2
	write_jobs "$c/jobs.json" alibaba
	_a "|hetzner aws gcp azure alibaba|0" "$(CASE_MATRIX=success _derive "$c")" \
		"a gate-off proof from run attempt 2 is still SKIP"

	# 6. ALL LEGS OFF — nothing ran, nothing found, no red. The genuinely-inert night.
	c="$tmp/alloff"
	mkdir -p "$c/proofs"
	printf '{"jobs":[{"name":"Nightly verdict rollup (5-cloud table + dedup issue)","conclusion":"success"}]}\n' >"$c/jobs.json"
	_a "|hetzner aws gcp azure alibaba|0" "$(CASE_MATRIX=success _derive "$c")" "no legs enabled ⇒ 0/5, no red"

	# 7. MATRIX FALLBACK — red aggregate, nothing attributable. Labelled `(matrix)`, never `job`.
	c="$tmp/matrix"
	mkdir -p "$c/proofs"
	printf '{"jobs":[{"name":"Nightly verdict rollup (5-cloud table + dedup issue)","conclusion":"success"}]}\n' >"$c/jobs.json"
	_a "matrix|hetzner aws gcp azure alibaba|0" "$(_derive "$c")" "matrix-wide red is labelled 'matrix', not the cloud-lookalike 'job'"
	_a "e2e nightly: matrix RED (floor · no per-leg proof)" \
		"$(cat "$c/out/issue-red-matrix.title")" "matrix red title cannot be mistaken for a cloud"

	# 7b. THE SAME MATRIX RED ON THE OTHER DIMENSION IS A DIFFERENT ISSUE. Both fixtures below are
	# byte-identical apart from the dimension, so a title collision here is a real collision.
	c="$tmp/matrix-full"
	mkdir -p "$c/proofs"
	printf '{"jobs":[{"name":"Nightly verdict rollup (5-cloud table + dedup issue)","conclusion":"success"}]}\n' >"$c/jobs.json"
	CASE_DIMENSION=full _derive "$c" >/dev/null
	_a "e2e nightly: matrix RED (full-bar · no per-leg proof)" \
		"$(cat "$c/out/issue-red-matrix.title")" "a full-bar matrix red does not collide with the floor's"

	# 8. NON-VACUITY — an all-green fixture must produce NO reds. Without this the guard could pass
	#    by finding nothing at all, which is exactly the failure it exists to catch.
	c="$tmp/green"
	local p
	for p in hetzner aws gcp azure alibaba; do write_summary "$c/proofs/$p/stamp" "$p" "nightly-777-1" success; done
	write_jobs "$c/jobs.json" hetzner=success aws=success gcp=success azure=success alibaba=success
	_a "||5" "$(CASE_MATRIX=success _derive "$c")" "all-green: 5/5 enabled and no red filed"

	# 9. A MIXED night, which is what a real 5-cloud run looks like once more legs are wired.
	c="$tmp/mixed"
	write_gate_off "$c/proofs" hetzner 777 1
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" failure
	write_summary "$c/proofs/e2e-proof-gcp-777/s" gcp "nightly-777-1" success
	write_gate_off "$c/proofs" alibaba 777 1
	write_jobs "$c/jobs.json" hetzner=success aws=failure gcp=success azure=failure alibaba=success
	_a "aws azure|hetzner alibaba|3" "$(_derive "$c")" "mixed: aws FAIL + gcp PASS + azure ran-without-proof"

	# 10. The existence cross-check DEGRADING must be loud. A renamed matrix job would otherwise put
	#    us straight back into "absence means never enabled" with nothing on screen to say so.
	c="$tmp/renamed"
	mkdir -p "$c/proofs" "$c/out"
	printf '{"jobs":[{"name":"Totally Renamed Job (aws)","conclusion":"failure"}]}\n' >"$c/jobs.json"
	local warn
	warn="$(PROOFS_DIR="$c/proofs" OUT_DIR="$c/out" JOBS_JSON="$c/jobs.json" RUN_ID=777 \
		MATRIX_RESULT=success RUN_URL=http://x derive 2>&1 | grep -c 'existence cross-check is DEAD' || true)"
	_a "1" "$warn" "a renamed provision job warns loudly instead of silently degrading"

	# 11. `gh api --paginate --slurp` returns an ARRAY of page objects. The three readers must see
	#     the same complete list, not just the first page or an unreadable multi-document stream.
	c="$tmp/paginated"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-08-25T060000Z" aws "nightly-777-1" success applied
	printf '%s\n' '[{"jobs":[{"name":"Provision + verify + teardown (real cloud) (aws)","conclusion":"success","steps":[{"name":"Guaranteed teardown (scope-locked cloud sweep)","conclusion":"success"}]}]},{"jobs":[{"name":"Nightly verdict rollup (5-cloud table + dedup issue)","conclusion":"success"}]}]' >"$c/jobs.json"
	_a "|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=success _derive "$c")" \
		"a slurped two-page jobs payload is normalized for every reader"
	_a "success" "$(JOBS_JSON="$c/jobs.json" job_conclusion aws)" \
		"the normalized payload still drives the job-conclusion reader"
	# UNMEASURED and not `done` since #4398: this fixture has a teardown step but no verification
	# receipt, and `done` now means "the cloud was re-listed and listed nothing". The pagination
	# reader is still what is under test — a payload whose second page was invisible would report
	# `unknown` (no such step), which is a different value from this one.
	_a "UNMEASURED" "$(PROOFS_DIR="$c/proofs" RUN_ATTEMPT=1 JOBS_JSON="$c/jobs.json" teardown_outcome aws)" \
		"the normalized payload still drives the teardown reader"

	# 12. LEDGER rows come from the same discovery, so the parity ledger cannot lose a run the table
	#     reported. Run 30341785056 appended nothing while showing a real aws failure.
	_a "aws	FAIL	aws: verdict for nightly-777-1	e2e-proof-aws-777" \
		"$(head -1 "$tmp/flat/out/ledger.tsv")" "ledger row is emitted for the leg the table reports"

	# 13. #1755 — THE DEDUP KEY MUST SEPARATE THE TWO DIMENSIONS. The same cloud red on the floor and
	#     on the full bar has to produce two DIFFERENT titles, because the filer dedups on an exact
	#     title match. Both fixtures are identical apart from the dimension: on 2026-08-02 the floor
	#     (ArgoCD install) and the full bar (five apply-stage defects) collapsed into one issue and
	#     the full bar's had to be filed by hand.
	c="$tmp/dim-floor"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" failure
	write_jobs "$c/jobs.json" aws
	CASE_DIMENSION=floor _derive "$c" >/dev/null
	local t_floor t_full
	t_floor="$(cat "$c/out/issue-red-aws.title")"

	c="$tmp/dim-full"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" failure
	write_jobs "$c/jobs.json" aws
	CASE_DIMENSION=full _derive "$c" >/dev/null
	t_full="$(cat "$c/out/issue-red-aws.title")"

	_a "e2e nightly: aws RED (floor)" "$t_floor" "a floor red is titled (floor)"
	_a "e2e nightly: aws RED (full-bar)" "$t_full" "a full-bar red is titled (full-bar)"
	_a "differ" "$([ "$t_floor" != "$t_full" ] && echo differ || echo COLLIDE)" \
		"the two dimensions cannot dedup onto one issue"

	# …and the same separation for `cli-demo`, which is where #1755's fix silently stopped holding.
	# `cli-demo` reached DIMENSIONS, FULL_EXCLUDES and its own fidelity arm but never dimension_label's
	# enumerated case, so it fell through to `floor` — and since the title IS the dedup key, a cli-demo
	# red and a genuine floor red on one cloud landed on ONE issue. #4086 was filed as
	# "hetzner RED (floor)" for a cli-demo console build failure that never touched a cloud, sending
	# every reader to the provisioning spine. A fixture per dimension is what makes that visible.
	local t_cli
	c="$tmp/dim-cli-demo"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" failure
	write_jobs "$c/jobs.json" aws
	CASE_DIMENSION=cli-demo _derive "$c" >/dev/null
	t_cli="$(cat "$c/out/issue-red-aws.title")"
	_a "e2e nightly: aws RED (cli-demo)" "$t_cli" "a cli-demo red is titled (cli-demo), not (floor) (#4086)"
	_a "differ" "$([ "$t_cli" != "$t_floor" ] && echo differ || echo COLLIDE)" \
		"a cli-demo red cannot dedup onto the floor's issue"

	# …and the fabric demo (#5153), which is a SCENARIO riding a dimension, not a dimension: run
	# 36648775773 went red only in the fabric gate after every floor assertion passed, and was filed
	# "gcp RED (floor)", contesting a proven floor cell.
	local t_fab
	c="$tmp/dim-fabric"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" failure
	write_jobs "$c/jobs.json" aws
	E2E_FABRIC_DEMO=1 _derive "$c" >/dev/null
	t_fab="$(cat "$c/out/issue-red-aws.title")"
	_a "e2e nightly: aws RED (fabric-demo)" "$t_fab" "a fabric-demo floor red is titled (fabric-demo), not (floor) (#5153)"
	_a "differ" "$([ "$t_fab" != "$t_floor" ] && echo differ || echo COLLIDE)" \
		"a fabric-demo red cannot dedup onto the floor's issue"
	_a "yes" "$(grep -q 'fabric demo (#845) rode this run' "$c/out/issue-red-aws.md" && echo yes || echo no)" \
		"the fabric-demo red's body names the base dimension and the fabric gate"
	_a "floor" "$(. "$c/out/state.env"; echo "$DIMENSION_LABEL")" \
		"the DIMENSION label is unchanged — only the issue title moves"

	# …and the riders, the same way: #5201/#5204/#5205 were floor nights red only in the keyless layer.
	local t_kl
	c="$tmp/dim-keyless"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" failure
	write_jobs "$c/jobs.json" aws
	E2E_KEYLESS_DB=1 _derive "$c" >/dev/null
	t_kl="$(cat "$c/out/issue-red-aws.title")"
	_a "e2e nightly: aws RED (keyless-db)" "$t_kl" "a keyless-db floor red is titled (keyless-db), not (floor)"
	_a "yes" "$(grep -q 'A scenario rider rode this run' "$c/out/issue-red-aws.md" && echo yes || echo no)" \
		"the rider red's body names the rider and the base dimension"
	c="$tmp/dim-riders"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" failure
	write_jobs "$c/jobs.json" aws
	E2E_SECRETS_XACCT=1 E2E_XACCT_REGISTRY=1 _derive "$c" >/dev/null
	_a "e2e nightly: aws RED (riders)" "$(cat "$c/out/issue-red-aws.title")" "two riders on one red title as (riders)"

	# …and a dimension nobody has heard of must STOP the filer, not render `RED ()`. That title is a
	# dedup key too, so every unknown dimension would collide onto one issue — the same failure in a
	# different costume. This script is `set -uo pipefail` without `-e`, so the refusal only
	# propagates because the caller asks for it.
	c="$tmp/dim-unknown"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" failure
	write_jobs "$c/jobs.json" aws
	# `derive` is driven DIRECTLY here, not through `_derive`: that harness discards the exit code
	# (it runs derive in a subshell and then unconditionally sources state.env), so asserting through
	# it would measure the harness and pass for the wrong reason.
	_a "no" "$( (PROOFS_DIR="$c/proofs" OUT_DIR="$c/out" JOBS_JSON="$c/jobs.json" RUN_ID=777 \
		MATRIX_RESULT=failure RUN_URL="http://x" E2E_DIMENSION=no-such-dimension \
		derive >/dev/null 2>&1) && echo yes || echo no)" \
		"an unknown dimension stops the filer instead of titling a red '()'"
	_a "absent" "$([ -f "$c/out/issue-red-aws.title" ] && echo PRESENT || echo absent)" \
		"...and no red title is written at all"

	# Back to the full-bar case — the state.env assertions below read `$c`.
	c="$tmp/dim-full"

	# The dimension reaches state.env so the ledger step reuses it instead of re-deriving (#1755).
	# shellcheck disable=SC1091
	. "$c/out/state.env"
	# shellcheck disable=SC2153
	_a "full" "${DIMENSION}" "state.env carries the dimension for the ledger step"

	# The COVERAGE title stays dimension-free — it reports unwired gate vars, which are identical on
	# both crons. A suffix here would orphan the open coverage issue and file a duplicate every Sunday.
	# shellcheck disable=SC2153
	_a "e2e nightly: 4 of 5 clouds are not enabled" "${COV_TITLE}" \
		"the coverage issue title is NOT dimension-suffixed"

	# The coverage dedup KEY (#1958). e2e-nightly.yml reads this and nothing else to find the standing
	# issue, so it must be emitted, and it must be an identity: constant across dimensions AND across
	# coverage counts. The title is neither — it moved from "4 of 5" to "1 of 5" as clouds came online,
	# and a hand-edit of `are`→`is` on #1720 defeated the anchored regex that used to match it.
	# shellcheck disable=SC2153
	_a "from:e2e-coverage" "${COV_LABEL}" \
		"the coverage dedup label is emitted for e2e-nightly.yml"
	_a "from:e2e-coverage" "$(_state "$tmp/s2-died-early/out" COV_LABEL)" \
		"the dedup label is CONSTANT — same value on a run whose coverage count differs"

	# ── Teardown outcome (#2330) ────────────────────────────────────────────────────────────────
	# Run 31459117502 was correctly reported RED and simultaneously left ~$105/mo of EKS + NAT
	# standing. The board said the first thing and had no way to say the second, so nobody knew to
	# sweep. These cases pin the distinction in both directions — a signal that only ever fires is
	# as useless as one that never does.

	# (T1) The leak fingerprint: the worker is killed mid-step, so the teardown step record carries
	#      NO conclusion at all. That empty conclusion is the whole tell.
	c="$tmp/t1-teardown-killed"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-08-11T060000Z" aws "nightly-777-1" failure applied
	write_jobs_steps "$c/jobs.json" aws null
	_a "aws|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=failure _derive "$c")" \
		"(T1) a killed teardown does not change the PASS/FAIL verdict — it is a separate axis"
	_a "aws" "$(_state "$c/out" UNSWEPT)" \
		"(T1) an EMPTY teardown conclusion is reported as UNSWEPT — the run 31459117502 fingerprint"
	# Both placements are deliberate and both are asserted: the table cell so the leg's own row
	# carries it, and the standalone block so it survives someone scanning only the prose.
	_a "1" "$(grep -c '^| aws |.*TEARDOWN DID NOT COMPLETE' "$c/out/summary.md")" \
		"(T1) the leg's OWN table row says its teardown did not complete"
	_a "1" "$(grep -c 'reclaims these out-of-band' "$c/out/summary.md")" \
		"(T1) and a standalone block tells the reader what to do about it"

	# (T2) A teardown that RAN is silent. Without this the warning fires every night and stops
	#      being read — the same way the capped-orphan ::error:: did.
	c="$tmp/t2-teardown-ran"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-08-11T060000Z" aws "nightly-777-1" failure applied
	write_jobs_steps "$c/jobs.json" aws success
	_a "" "$(CASE_MATRIX=failure _derive "$c" >/dev/null; _state "$c/out" UNSWEPT)" \
		"(T2) a teardown that reached a conclusion is NOT reported as unswept"
	_a "0" "$(grep -c 'TEARDOWN DID NOT COMPLETE' "$c/out/summary.md")" \
		"(T2) and the summary stays quiet — a warning that always fires is not a warning"

	# (T3) An explicitly `cancelled` teardown is the same leak wearing a different label.
	c="$tmp/t3-teardown-cancelled"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-08-11T060000Z" aws "nightly-777-1" failure applied
	write_jobs_steps "$c/jobs.json" aws cancelled
	_a "aws" "$(CASE_MATRIX=failure _derive "$c" >/dev/null; _state "$c/out" UNSWEPT)" \
		"(T3) an explicitly cancelled teardown is UNSWEPT too, not just an empty one"

	# (T4) The step is missing entirely — a rename, or a payload without steps. `unknown` must NOT
	#      become `done`: absence of evidence is not a swept account. It reports nothing rather
	#      than claiming the account is clean.
	c="$tmp/t4-teardown-step-missing"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-08-11T060000Z" aws "nightly-777-1" failure applied
	write_jobs_steps "$c/jobs.json" aws none
	_a "" "$(CASE_MATRIX=failure _derive "$c" >/dev/null; _state "$c/out" UNSWEPT)" \
		"(T4) a missing teardown step is unknown, never a false UNSWEPT alarm"

	# (T5) A GREEN leg can be unswept. This is the case the PASS/FAIL table structurally cannot
	#      express, and the reason the signal is a separate axis rather than a detail on a red.
	c="$tmp/t5-green-but-unswept"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-08-11T060000Z" aws "nightly-777-1" success applied
	write_jobs_steps "$c/jobs.json" aws null success
	_a "|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=success _derive "$c")" \
		"(T5) the leg still PASSES — teardown outcome does not rewrite the verdict"
	_a "aws" "$(_state "$c/out" UNSWEPT)" \
		"(T5) a PASSING leg whose teardown was killed is still reported as possibly billing"

	# ── The post-teardown CLOUD MEASUREMENT (#4398) ─────────────────────────────────────────────
	#
	# T1–T5 above pin "did the sweep finish". These pin "and is the account actually empty" — the
	# question the old `*) echo "done"` answered by inference and could not answer any other way.
	#
	# THE FIXTURES ARE NOT COMPOSED, in both halves, and each half has its own reason.
	#
	#   · The JOBS PAYLOAD is CAPTURED: testdata/nightly-jobs-34453355398.json is the real
	#     `gh api runs/34453355398/jobs --paginate --slurp` response, projected to the four fields
	#     this script reads (`jq '[.[] | {jobs: [.jobs[] | {name, conclusion,
	#     steps: [.steps[] | {name, conclusion}]}]}]'`) and otherwise untouched. It carries the exact
	#     defect: the gcp leg's JOB is `failure`, its `Guaranteed teardown` step is `success`, and
	#     the old reader called that `done` — a swept account — having asked nothing.
	#   · The RECEIPTS are PRODUCED BY THE REAL PRODUCER: write_verdict below drives probe_gate and
	#     `sweep-probe.sh --record-verdict`, the same two functions the workflow drives. A payload
	#     that is merely receipt-SHAPED would prove this reader parses the fixture, not the receipt,
	#     and would let the two files' idea of the contract drift silently apart.
	local jobs_real verdict_lib
	jobs_real="$(dirname "${BASH_SOURCE[0]}")/testdata/nightly-jobs-34453355398.json"
	verdict_lib="$(dirname "${BASH_SOURCE[0]}")/lib/sweep-probe.sh"

	# NON-VACUITY FIRST. Every assertion below is about a job and a step inside that captured file;
	# if the projection ever loses either, the cases would pass by finding nothing.
	_a "yes" "$(jq -e '[.[].jobs[] | select(.name | endswith("(gcp)")) | .steps[] | select(.name | startswith("Guaranteed teardown"))] | length == 1' "$jobs_real" >/dev/null 2>&1 && echo yes || echo no)" \
		"(V0) the captured payload really contains the gcp leg's teardown step"
	_a "success" "$(jq -r '[.[].jobs[] | select(.name | endswith("(gcp)")) | .steps[] | select(.name | startswith("Guaranteed teardown"))][0].conclusion' "$jobs_real")" \
		"(V0) …and that step concluded SUCCESS on a job that went RED — the shape the old reader called done"

	# write_verdict <dir> <provider> <run-tag> <exit-code> [type:reason]
	#
	# Mirrors finalize_verification's own control flow, which is what makes the fixture faithful: a
	# LEAK (exit 1) returns before probe_gate is ever reached, so it leaves no attestation; exit 0
	# and exit 4 both reach probe_gate, and only the first of those attests.
	write_verdict() {
		local dir="$1" prov="$2" tag="$3" rc="$4" unver="${5:-}" work
		work="$(mktemp -d)"
		mkdir -p "$dir"
		(
			export PROBE_LEDGER="$work/ledger" PROBE_UNATTRIB_LEDGER="$work/unattrib" \
				PROBE_ATTEST_FILE="$work/attest" PROBE_VERDICT_FILE="${dir}/teardown-verify.json"
			# shellcheck source=scripts/e2e/lib/sweep-probe.sh
			. "$verdict_lib"
			probe_reset
			[ -n "$unver" ] && probe_note_unverifiable "${unver%%:*}" "${unver#*:}"
			[ "$rc" = "1" ] || probe_gate "$prov" "run ${tag}" >/dev/null 2>&1 || true
			probe_write_verdict "$prov" "$tag" "run ${tag}" "$rc" >/dev/null
		)
		rm -rf "$work"
	}

	# (V1) THE DEFECT, on the captured payload. A concluded teardown step with NO measurement
	#      attached is UNMEASURED — never `done`. This is also the transitional state of every leg
	#      until the verification step reaches the default branch, so it has to be a word, not a
	#      silent fallback to either neighbour.
	c="$tmp/v1-no-receipt"
	mkdir -p "$c/proofs"
	cp "$jobs_real" "$c/jobs.json"
	write_summary "$c/proofs/e2e-proof-gcp-r/s" gcp "nightly-34453355398-1" failure applied
	_a "UNMEASURED" "$(PROOFS_DIR="$c/proofs" RUN_ID=34453355398 RUN_ATTEMPT=1 JOBS_JSON="$c/jobs.json" teardown_outcome gcp)" \
		"(V1) a concluded teardown with no cloud measurement is UNMEASURED, never 'done'"
	# All five legs, because the captured run really did have all five matrix jobs and none of them
	# carries a receipt: this IS the transitional shape, and it must be reported, not swallowed.
	_a "hetzner aws gcp azure alibaba" "$(CASE_RUN_ID=34453355398 CASE_MATRIX=failure _derive "$c" >/dev/null; _state "$c/out" TEARDOWN_UNMEASURED)" \
		"(V1) …and it is reported as such rather than swallowed"
	_a "" "$(_state "$c/out" RESIDUAL)" "(V1) an absent measurement is NOT a residual finding"
	# …and files nothing. UNMEASURED is the transitional state of EVERY leg until the verification
	# step is live on the default branch, so a filer here would post five issues a night that say
	# nothing about any cloud (#4620).
	_a "0" "$(find "$c/out" -name 'issue-residual-*' 2>/dev/null | grep -c . || true)" \
		"(V1) …and files no issue: a missing measurement is not a finding about a cloud"

	# (V2) The same payload, with a CLEAN receipt: the cloud was re-listed and listed nothing.
	c="$tmp/v2-clean"
	mkdir -p "$c/proofs"
	cp "$jobs_real" "$c/jobs.json"
	write_summary "$c/proofs/e2e-proof-gcp-r/s" gcp "nightly-34453355398-1" failure applied
	# All five, so the "quiet summary" assertion below is about a fully measured night rather than
	# about gcp drowned out by four unmeasured neighbours.
	for p in hetzner aws gcp azure alibaba; do
		write_verdict "$c/proofs/e2e-teardown-verify-${p}-r" "$p" "nightly-34453355398-1" 0
	done
	_a "done" "$(PROOFS_DIR="$c/proofs" RUN_ID=34453355398 RUN_ATTEMPT=1 JOBS_JSON="$c/jobs.json" teardown_outcome gcp)" \
		"(V2) a CLEAN receipt is the ONLY thing that yields 'done'"
	CASE_RUN_ID=34453355398 CASE_MATRIX=failure _derive "$c" >/dev/null
	_a "0" "$(grep -c 'RESIDUAL CLOUD RESOURCES\|TEARDOWN UNVERIFIED\|No post-teardown cloud measurement' "$c/out/summary.md")" \
		"(V2) …and a measured-clean leg leaves the summary quiet"

	# (V3) A RESIDUAL receipt. The cloud answered, after the sweep, that something is still there.
	c="$tmp/v3-residual"
	mkdir -p "$c/proofs"
	cp "$jobs_real" "$c/jobs.json"
	write_summary "$c/proofs/e2e-proof-gcp-r/s" gcp "nightly-34453355398-1" failure applied
	write_verdict "$c/proofs/e2e-teardown-verify-gcp-r" gcp "nightly-34453355398-1" 1
	_a "RESIDUAL" "$(PROOFS_DIR="$c/proofs" RUN_ID=34453355398 RUN_ATTEMPT=1 JOBS_JSON="$c/jobs.json" teardown_outcome gcp)" \
		"(V3) a leak found by the post-sweep re-list is RESIDUAL"
	CASE_RUN_ID=34453355398 CASE_MATRIX=failure _derive "$c" >/dev/null
	_a "gcp" "$(_state "$c/out" RESIDUAL)" "(V3) it reaches state.env on its own key"
	_a "1" "$(grep -c '^| gcp |.*RESIDUAL' "$c/out/summary.md")" "(V3) the leg's OWN row carries it"
	_a "1" "$(grep -c 'RESIDUAL CLOUD RESOURCES' "$c/out/summary.md")" \
		"(V3) and a standalone block tells the reader what to do"
	_a "" "$(_state "$c/out" TEARDOWN_UNVERIFIABLE)" "(V3) a LEAK is not a failure to look"

	# ── (V3 · #4620) THE FILING, not just the measurement. ───────────────────────────────────────
	#
	# Before this, `grep -rn 'RESIDUAL' .github/` returned two hits and both were comments: the
	# rollup step sourced state.env and read REDS and COV_LABEL out of it and nothing else. A
	# MEASURED billing leak therefore existed in exactly one block of one step summary. These
	# assertions are about the ARTEFACTS the workflow posts, which is the half that was missing.
	_a "e2e nightly: gcp RESIDUAL — cloud resources still billing after teardown" \
		"$(cat "$c/out/issue-residual-gcp.title")" \
		"(V3) a residual finding renders an issue title of its own"
	# The collision this title exists to avoid is not hypothetical: deduping a cleanup defect onto
	# `e2e nightly: <cloud> RED (<dimension>)` files it under a provisioning title, where every
	# reader starts at the deploy spine. Tested as a PROPERTY of the string, not as a second literal.
	_a "distinct" "$(case "$(cat "$c/out/issue-residual-gcp.title")" in *" RED ("*) echo COLLIDES ;; *) echo distinct ;; esac)" \
		"(V3) …whose stem cannot dedup onto the red filer's title"
	_a "from:e2e-residual" "$(_state "$c/out" RESIDUAL_LABEL)" \
		"(V3) …and the filer's identity label reaches the workflow as data, not as a retyped literal"
	_a "1" "$(grep -c 'the cloud was re-listed after the sweep and STILL LISTS billable resources' "$c/out/issue-residual-gcp.md")" \
		"(V3) the body quotes the RECEIPT'S OWN reason, not this script's paraphrase of it"
	_a "1" "$(grep -c 'ALETHIA_E2E_ENV=34453355398-1 .*\./scripts/e2e/gcp-cleanup\.sh' "$c/out/issue-residual-gcp.md")" \
		"(V3) …and the scope-locked sweep command, with THIS run's handle filled in"

	# (V3b) A RESIDUAL receipt that ALSO could not check one resource type. Two things at once, and
	#       the body has to carry the first without republishing the second: `unverifiable[]` is this
	#       repo's own vocabulary, `unverifiable_detail[]` is up to 200 characters of VERBATIM
	#       provider CLI stderr. #1854 is what a verbatim republish from this workflow costs, and an
	#       issue body is more public than the artifact probe_withhold_detail already guards.
	c="$tmp/v3b-residual-partial"
	mkdir -p "$c/proofs"
	cp "$jobs_real" "$c/jobs.json"
	write_summary "$c/proofs/e2e-proof-gcp-r/s" gcp "nightly-34453355398-1" failure applied
	write_verdict "$c/proofs/e2e-teardown-verify-gcp-r" gcp "nightly-34453355398-1" 1 "cloud-sql:exit 1 — PERMISSION_DENIED sekrit-token"
	CASE_RUN_ID=34453355398 CASE_MATRIX=failure _derive "$c" >/dev/null
	_a "1" "$(grep -c 'cloud-sql' "$c/out/issue-residual-gcp.md")" \
		"(V3b) the body names the resource types that could not be checked"
	_a "0" "$(grep -c 'PERMISSION_DENIED\|sekrit-token' "$c/out/issue-residual-gcp.md")" \
		"(V3b) …and NEVER the receipt's verbatim CLI stderr"

	# (V3c) THE ATTEMPT IS PART OF THE RECEIPT'S IDENTITY HERE TOO. A receipt stamped attempt 1
	#       must not supply the reason for an issue filed about attempt 2 — the stale one is the
	#       more optimistic by construction, and this filer's whole product is a quotation.
	_a "" "$(RUN_ID=34453355398 RUN_ATTEMPT=2 PROOFS_DIR="$c/proofs" teardown_receipt_path gcp RESIDUAL)" \
		"(V3c) another attempt's receipt is not this attempt's evidence"
	_a "" "$(RUN_ID=34453355398 RUN_ATTEMPT=1 PROOFS_DIR="$c/proofs" teardown_receipt_path aws RESIDUAL)" \
		"(V3c) …and neither is another cloud's"
	_a "found" "$(RUN_ID=34453355398 RUN_ATTEMPT=1 PROOFS_DIR="$c/proofs" teardown_receipt_path gcp RESIDUAL >/dev/null && [ -n "$(RUN_ID=34453355398 RUN_ATTEMPT=1 PROOFS_DIR="$c/proofs" teardown_receipt_path gcp RESIDUAL)" ] && echo found || echo MISSING)" \
		"(V3c) …but this run's own receipt IS found, so the two above are not vacuous"

	# ── (V3d · #4620) THE CONSUMER EXISTS, AND IT IS REACHABLE. ──────────────────────────────────
	#
	# The ONLY assertion in this file that reads the workflow, and it is here because the defect it
	# guards is invisible to every other test in it. The PRODUCER was correct the whole time: #4398
	# wrote RESIDUAL into state.env and rendered its banner, and every V-case above passed — while
	# `grep -rn 'RESIDUAL' .github/` returned two hits and both were comments. A measured billing
	# leak with no consumer satisfies every test of the measurement.
	#
	# TWO conditions, because either alone is satisfiable by the state this issue was filed about.
	# The key must be READ outside a comment — a comment naming it is exactly what was there — and
	# it must be read BEFORE the red filer's all-green `exit 0`, which ENDS THE STEP. A filer below
	# that line is unreachable in precisely the case it exists for: every leg green and the accounts
	# not empty, which is the state the teardown axis was made orthogonal in order to report.
	local wf red_exit use_line green_line post_line
	wf="$(dirname "${BASH_SOURCE[0]}")/../../.github/workflows/e2e-nightly.yml"
	if [ -f "$wf" ]; then
		use_line="$(grep -nE '\$\{RESIDUAL[^_]|\$RESIDUAL([^_A-Za-z0-9]|$)' "$wf" | grep -vE ':[[:space:]]*#' | head -n1 | cut -d: -f1)"
		green_line="$(grep -n 'nightly rollup all-green' "$wf" | head -n1 | cut -d: -f1)"
		red_exit="${green_line:-}"
		_a "yes" "$([ -n "$use_line" ] && echo yes || echo no)" \
			"(V3d) e2e-nightly.yml READS the RESIDUAL key outside a comment — the consumer exists"
		_a "reachable" "$([ -n "$use_line" ] && [ -n "$red_exit" ] && [ "$use_line" -lt "$red_exit" ] && echo reachable || echo UNREACHABLE-BELOW-THE-ALL-GREEN-EXIT)" \
			"(V3d) …and reads it BEFORE the red filer's all-green exit, which ends the step"
	else
		_a "readable" "MISSING" "(V3d) the workflow this script feeds is readable from the self-test"
	fi

	# ── (I · #5645) AN IMAGER UPLOAD SERVER THAT OUTLIVED ITS BUILD IS A LEAK, NOT A WARNING. ────
	#
	# The recorded shape: server 168216231 `hcloud-upload-image-d4034d08`, created during the
	# 2026-10-01 nightly and still listed on 2026-10-07. Before #5645 the only trace of it was a
	# `::warning::` in the hetzner job log — this rollup said nothing, and these cases are red there.
	#
	# The receipt is written by the REAL producer (sweep-probe.sh's probe_note_finding and
	# probe_write_verdict, the same library the workflow runs), then `measured_at` is PINNED: the
	# producer stamps "now", and an age judged against the wall clock would turn the young fixture
	# into a leak as the calendar moves — a dated fixture rotting into a red.
	write_imager_verdict() { # <dir> <tag> <measured_at> <id:name:created>...
		local dir="$1" tag="$2" at="$3" work spec
		shift 3
		work="$(mktemp -d)"
		mkdir -p "$dir"
		(
			export PROBE_LEDGER="$work/ledger" PROBE_UNATTRIB_LEDGER="$work/unattrib" \
				PROBE_ATTEST_FILE="$work/attest" PROBE_VERDICT_FILE="${dir}/teardown-verify.json"
			# shellcheck source=scripts/e2e/lib/sweep-probe.sh
			. "$verdict_lib"
			probe_reset
			for spec in "$@"; do
				probe_note_finding imager-upload-server "${spec%%:*}" "$(printf '%s' "$spec" | cut -d: -f2)" "${spec#*:*:}"
			done
			probe_note_unattributable imager-upload-helpers "unlabelled"
			probe_gate hetzner "run ${tag}" >/dev/null 2>&1 || true
			probe_write_verdict hetzner "$tag" "run ${tag}" 0 >/dev/null
		)
		jq --arg at "$at" '.measured_at = $at' "${dir}/teardown-verify.json" >"$work/r" && mv "$work/r" "${dir}/teardown-verify.json"
		rm -rf "$work"
	}
	# THE TIMESTAMP FORMATS. hcloud CLI v1.67.0 (pinned in e2e-nightly.yml) renders `-o json` through
	# Go's json.Encoder over hcloud-go's schema.Server.Created (a time.Time), so the RECORDED shape
	# is RFC 3339 with nanoseconds and a `Z` — 168216231 below. jq's fromdateiso8601 accepts
	# neither the fraction nor an offset, so both are normalised, and each form has a case that goes
	# red if its normalisation is dropped. The young server's `+00:00` is SYNTHETIC: the pinned CLI
	# does not emit it; it pins the offset branch for an API or CLI that renders one.
	c="$tmp/i1-imager-leak"
	mkdir -p "$c/proofs"
	cp "$jobs_real" "$c/jobs.json"
	write_summary "$c/proofs/e2e-proof-hetzner-r/s" hetzner "nightly-34453355398-1" success applied
	write_imager_verdict "$c/proofs/e2e-teardown-verify-hetzner-r" "nightly-34453355398-1" "2026-10-07T04:31:00Z" \
		"168216231:hcloud-upload-image-d4034d08:2026-10-01T03:41:12.123456Z" \
		"170000001:hcloud-upload-image-aaaa0001:2026-10-07T04:20:00+00:00"
	CASE_RUN_ID=34453355398 CASE_MATRIX=success _derive "$c" >/dev/null
	_a "168216231" "$(_state "$c/out" IMAGER_LEAKS)" \
		"(I1) a six-day-old upload server reaches state.env as a LEAK — and the 11-minute-old one does not"
	_a "1" "$(grep -c 'LEAK — hcloud-upload-image server(s) still billing: 168216231' "$c/out/summary.md")" \
		"(I1) the step summary carries a LEAK banner naming the server id"
	_a "1" "$(grep -c '^> | `168216231` | `hcloud-upload-image-d4034d08` | 2026-10-01T03:41:12.123456Z | 144h | yes |$' "$c/out/summary.md")" \
		"(I1) …with its first-seen (creation) time, its age at this nightly, and that it bills while stopped"
	_a "1" "$(grep -c 'younger than 12h: 170000001' "$c/out/summary.md")" \
		"(I1) the young one is NAMED, but as a possibly in-flight build, not a leak"
	_a "e2e nightly: hetzner LEAK — hcloud-upload-image server(s) still billing" \
		"$(cat "$c/out/issue-imager-leak.title" 2>/dev/null)" "(I1) an issue title is rendered for the workflow to file"
	_a "1" "$(grep -c '^| `168216231` | `hcloud-upload-image-d4034d08` | 2026-10-01T03:41:12.123456Z | 144h | yes |$' "$c/out/issue-imager-leak.md" 2>/dev/null || true)" \
		"(I1) …and its body carries the same row"
	_a "0" "$(grep -c '170000001' "$c/out/issue-imager-leak.md" 2>/dev/null || true)" \
		"(I1) …and does NOT call the young one a leak"
	_a "" "$(_state "$c/out" RESIDUAL)" "(I1) an imager leak is NOT a RESIDUAL — that is a claim about this run's LABELLED resources"
	_a "not-red" "$(case " $(_state "$c/out" REDS) " in *" hetzner "*) echo red ;; *) echo not-red ;; esac)" \
		"(I1) …and it does not red the hetzner leg: the account and the product are different questions"

	# (I2) The receipt of ANOTHER attempt carries the same server — it must not answer for this one.
	c="$tmp/i2-other-attempt"
	mkdir -p "$c/proofs"
	cp "$jobs_real" "$c/jobs.json"
	write_summary "$c/proofs/e2e-proof-hetzner-r/s" hetzner "nightly-34453355398-1" success applied
	write_imager_verdict "$c/proofs/e2e-teardown-verify-hetzner-r" "nightly-34453355398-2" "2026-10-07T04:31:00Z" \
		"168216231:hcloud-upload-image-d4034d08:2026-10-01T03:41:12.123456Z"
	CASE_RUN_ID=34453355398 CASE_MATRIX=success _derive "$c" >/dev/null
	_a "" "$(_state "$c/out" IMAGER_LEAKS)" "(I2) another attempt's receipt does not report a leak for this one"
	_a "absent" "$([ -e "$c/out/issue-imager-leak.md" ] && echo present || echo absent)" "(I2) …and renders no issue body"

	# (I3) A finding with no usable creation time resolves toward being SEEN.
	c="$tmp/i3-no-created"
	mkdir -p "$c/proofs"
	cp "$jobs_real" "$c/jobs.json"
	write_summary "$c/proofs/e2e-proof-hetzner-r/s" hetzner "nightly-34453355398-1" success applied
	write_imager_verdict "$c/proofs/e2e-teardown-verify-hetzner-r" "nightly-34453355398-1" "2026-10-07T04:31:00Z" \
		"168216231:hcloud-upload-image-d4034d08:"
	CASE_RUN_ID=34453355398 CASE_MATRIX=success _derive "$c" >/dev/null
	_a "168216231" "$(_state "$c/out" IMAGER_LEAKS)" "(I3) an upload server whose age cannot be computed is a LEAK, not silence"
	_a "1" "$(grep -c '| `168216231` | `hcloud-upload-image-d4034d08` | unknown | unknown | yes |' "$c/out/summary.md")" \
		"(I3) …and says its age is unknown rather than inventing one"

	# (I4) The workflow BRANCHES on the key and POSTS the body, both before the all-green exit — the
	#      V3d argument: a correct producer with no consumer is the state #5645 was filed about.
	#      BOUNDARY: this reads the workflow's text, so it proves the consumer is present and placed
	#      above the exit, not that GitHub runs it. A mention in an `echo` does not count — the guard
	#      line is matched whole, which is what made a first cut of this check pass with the branch
	#      disabled.
	if [ -f "$wf" ]; then
		use_line="$(grep -nF 'if [ -n "${IMAGER_LEAKS// /}" ]; then' "$wf" | head -n1 | cut -d: -f1)"
		post_line="$(grep -nE 'gh issue (create|edit) .*issue-imager-leak\.md' "$wf" | grep -vE ':[[:space:]]*#' | head -n1 | cut -d: -f1)"
		_a "reachable" "$([ -n "$use_line" ] && [ -n "$post_line" ] && [ -n "$red_exit" ] && [ "$use_line" -lt "$post_line" ] && [ "$post_line" -lt "$red_exit" ] && echo reachable || echo UNREACHABLE-OR-UNREAD)" \
			"(I4) e2e-nightly.yml branches on IMAGER_LEAKS and posts the body before the red filer's all-green exit"
	fi

	# (V4) THE DISTINCTION THIS WHOLE CHANGE TURNS ON. `we asked and it was empty` and `we could not
	#      ask` must never be one value. The two fixtures differ in the sweeper's exit status alone —
	#      0 vs 4 — and every visible byte of a sweep log could be identical.
	c="$tmp/v4-unverifiable"
	mkdir -p "$c/proofs"
	cp "$jobs_real" "$c/jobs.json"
	write_summary "$c/proofs/e2e-proof-gcp-r/s" gcp "nightly-34453355398-1" failure applied
	write_verdict "$c/proofs/e2e-teardown-verify-gcp-r" gcp "nightly-34453355398-1" 4 "cloud-sql:exit 1 — PERMISSION_DENIED"
	_a "UNVERIFIABLE" "$(PROOFS_DIR="$c/proofs" RUN_ID=34453355398 RUN_ATTEMPT=1 JOBS_JSON="$c/jobs.json" teardown_outcome gcp)" \
		"(V4) a probe that could not answer is UNVERIFIABLE"
	_a "differ" "$([ "$(PROOFS_DIR="$c/proofs" RUN_ID=34453355398 RUN_ATTEMPT=1 JOBS_JSON="$c/jobs.json" teardown_outcome gcp)" != \
		"$(PROOFS_DIR="$tmp/v2-clean/proofs" RUN_ID=34453355398 RUN_ATTEMPT=1 JOBS_JSON="$c/jobs.json" teardown_outcome gcp)" ] && echo differ || echo COLLAPSED)" \
		"(V4) CLEAN and UNVERIFIABLE do NOT collapse onto one value"
	CASE_RUN_ID=34453355398 CASE_MATRIX=failure _derive "$c" >/dev/null
	_a "gcp" "$(_state "$c/out" TEARDOWN_UNVERIFIABLE)" "(V4) it reaches state.env"
	_a "" "$(_state "$c/out" RESIDUAL)" "(V4) …and is NOT reported as a confirmed leak"
	_a "1" "$(grep -c 'TEARDOWN UNVERIFIED' "$c/out/summary.md")" "(V4) the block says nothing proves the account is empty"
	# ANNOTATED, NOT FILED (#4620). A systematically timing-out probe would otherwise file every
	# night, which is the always-red mode sweep-probe.sh's own header warns turns a signal into noise.
	_a "0" "$(find "$c/out" -name 'issue-residual-*' 2>/dev/null | grep -c . || true)" \
		"(V4) …and files no issue: 'nobody could look' is a different, noisier ask than a measured leak"

	# (V5) THE STEP CONCLUSION STILL OUTRANKS THE RECEIPT. A worker killed mid-sweep is a different
	#      claim from any verdict about the cloud: the sweep did not finish. UNSWEPT wins, and a
	#      stale-looking CLEAN receipt cannot talk over it.
	c="$tmp/v5-killed-with-receipt"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" failure applied
	write_jobs_steps "$c/jobs.json" aws null
	write_verdict "$c/proofs/e2e-teardown-verify-aws-777" aws "nightly-777-1" 0
	_a "aws" "$(CASE_MATRIX=failure _derive "$c" >/dev/null; _state "$c/out" UNSWEPT)" \
		"(V5) an empty teardown conclusion is still UNSWEPT even with a CLEAN receipt present"

	# (V6) A receipt naming ANOTHER run must be invisible — the #1613 rule, applied to this payload.
	#      `demos/proofs/<provider>/` is checked in and rides the artifact, so a stale receipt is not
	#      hypothetical.
	c="$tmp/v6-stale-receipt"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" failure applied
	write_jobs_steps "$c/jobs.json" aws success
	write_verdict "$c/proofs/e2e-teardown-verify-aws-111" aws "nightly-111-1" 0
	_a "UNMEASURED" "$(PROOFS_DIR="$c/proofs" RUN_ID=777 RUN_ATTEMPT=1 JOBS_JSON="$c/jobs.json" teardown_outcome aws)" \
		"(V6) a CLEAN receipt from another run does not answer for this one"

	# (V7) …nor does another CLOUD's. Five legs write five receipts into one downloaded tree.
	c="$tmp/v7-other-cloud"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" failure applied
	write_jobs_steps "$c/jobs.json" aws success
	write_verdict "$c/proofs/e2e-teardown-verify-gcp-777" gcp "nightly-777-1" 0
	_a "UNMEASURED" "$(PROOFS_DIR="$c/proofs" RUN_ID=777 RUN_ATTEMPT=1 JOBS_JSON="$c/jobs.json" teardown_outcome aws)" \
		"(V7) gcp's CLEAN receipt does not make aws clean"

	# (V8) A word this reader does not know is UNMEASURED, not `done`. A verdict vocabulary that
	#      grows on the producer's side must not silently become "clean" on the consumer's.
	c="$tmp/v8-unknown-verdict"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" failure applied
	write_jobs_steps "$c/jobs.json" aws success
	mkdir -p "$c/proofs/e2e-teardown-verify-aws-777"
	printf '{"provider":"aws","run_tag":"nightly-777-1","verdict":"PROBABLY_FINE"}\n' \
		>"$c/proofs/e2e-teardown-verify-aws-777/teardown-verify.json"
	_a "UNMEASURED" "$(PROOFS_DIR="$c/proofs" RUN_ID=777 RUN_ATTEMPT=1 JOBS_JSON="$c/jobs.json" teardown_outcome aws)" \
		"(V8) an unrecognised verdict is UNMEASURED, never 'done'"

	# (V10) TWO RECEIPTS FOR ONE PROVIDER RESOLVE WORST-FIRST, NOT PATH-FIRST.
	#
	#       Not reachable through today's one-artifact-per-leg upload — which is exactly the state
	#       every resolution bug is in before it becomes reachable. `find … | LC_ALL=C sort` orders
	#       by PATH, so a CLEAN in a directory that sorts early silently outranked a RESIDUAL that
	#       sorts late: the ambiguous case resolving TOWARD clean, which is the one direction this
	#       whole file forbids. The fixture puts them in that order deliberately.
	c="$tmp/v10-two-receipts"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" failure applied
	write_jobs_steps "$c/jobs.json" aws success
	write_verdict "$c/proofs/aaa-clean" aws "nightly-777-1" 0
	write_verdict "$c/proofs/zzz-residual" aws "nightly-777-1" 1
	_a "RESIDUAL" "$(PROOFS_DIR="$c/proofs" RUN_ID=777 RUN_ATTEMPT=1 JOBS_JSON="$c/jobs.json" teardown_outcome aws)" \
		"(V10) a RESIDUAL receipt outranks a CLEAN one that sorts earlier by path"
	c="$tmp/v10-unverifiable-over-clean"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" failure applied
	write_jobs_steps "$c/jobs.json" aws success
	write_verdict "$c/proofs/aaa-clean" aws "nightly-777-1" 0
	write_verdict "$c/proofs/zzz-unver" aws "nightly-777-1" 4 "cloud-sql:exit 1 — PERMISSION_DENIED"
	_a "UNVERIFIABLE" "$(PROOFS_DIR="$c/proofs" RUN_ID=777 RUN_ATTEMPT=1 JOBS_JSON="$c/jobs.json" teardown_outcome aws)" \
		"(V10) …and 'nobody could look' outranks 'measured empty' too"

	# ⚠️ BOTH ORDERINGS, and the first cut had only one — which made "both orderings tested" a false
	#    sentence in a PR body. With the worse verdict always in the LATER-sorting directory, a
	#    last-write-wins accumulator passes every case above: dropping `[ -n "$best" ] ||` from the
	#    CLEAN arm, and dropping the RESIDUAL guard from the UNVERIFIABLE arm, both SURVIVED. The
	#    direction the comment on teardown_verdict says must never happen — the worse finding
	#    arriving FIRST and being overwritten by a cleaner one — was the direction never exercised.
	c="$tmp/v10-residual-first"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" failure applied
	write_jobs_steps "$c/jobs.json" aws success
	write_verdict "$c/proofs/aaa-residual" aws "nightly-777-1" 1
	write_verdict "$c/proofs/zzz-clean" aws "nightly-777-1" 0
	_a "RESIDUAL" "$(PROOFS_DIR="$c/proofs" RUN_ID=777 RUN_ATTEMPT=1 JOBS_JSON="$c/jobs.json" teardown_outcome aws)" \
		"(V10) a CLEAN receipt that sorts LATER cannot overwrite a RESIDUAL one"
	c="$tmp/v10-residual-first-vs-unver"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" failure applied
	write_jobs_steps "$c/jobs.json" aws success
	write_verdict "$c/proofs/aaa-residual" aws "nightly-777-1" 1
	write_verdict "$c/proofs/zzz-unver" aws "nightly-777-1" 4 "cloud-sql:exit 1 — PERMISSION_DENIED"
	_a "RESIDUAL" "$(PROOFS_DIR="$c/proofs" RUN_ID=777 RUN_ATTEMPT=1 JOBS_JSON="$c/jobs.json" teardown_outcome aws)" \
		"(V10) …nor can a later UNVERIFIABLE one — a confirmed leak outranks 'nobody could look'"
	c="$tmp/v10-unver-first"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" failure applied
	write_jobs_steps "$c/jobs.json" aws success
	write_verdict "$c/proofs/aaa-unver" aws "nightly-777-1" 4 "cloud-sql:exit 1 — PERMISSION_DENIED"
	write_verdict "$c/proofs/zzz-clean" aws "nightly-777-1" 0
	_a "UNVERIFIABLE" "$(PROOFS_DIR="$c/proofs" RUN_ID=777 RUN_ATTEMPT=1 JOBS_JSON="$c/jobs.json" teardown_outcome aws)" \
		"(V10) …nor can a later CLEAN one overwrite an UNVERIFIABLE"

	# (V11) A PREVIOUS ATTEMPT'S RECEIPT MUST NOT ANSWER FOR THIS ONE.
	#
	#       The producer stamps `nightly-<run_id>-<run_attempt>`; matching only `nightly-<run_id>-*`
	#       throws the attempt away. A RE-RUN is exactly what follows a flaky teardown, and the
	#       stale receipt is the more optimistic one by construction — the attempt that did not
	#       finish is the one whose sweep was killed. Worst-wins cannot save it: to a prefix match
	#       both receipts are "this run".
	c="$tmp/v11-stale-attempt"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-2" failure applied
	write_jobs_steps "$c/jobs.json" aws success
	write_verdict "$c/proofs/e2e-teardown-verify-aws-777-1" aws "nightly-777-1" 0
	_a "UNMEASURED" "$(PROOFS_DIR="$c/proofs" RUN_ID=777 RUN_ATTEMPT=2 JOBS_JSON="$c/jobs.json" teardown_outcome aws)" \
		"(V11) attempt 1's CLEAN receipt does not answer for attempt 2"
	# …and the same receipt DOES answer for its own attempt, so the matcher is not simply broken.
	_a "done" "$(PROOFS_DIR="$c/proofs" RUN_ID=777 RUN_ATTEMPT=1 JOBS_JSON="$c/jobs.json" teardown_outcome aws)" \
		"(V11) …while it still answers for attempt 1"
	# RUN_ATTEMPT unset is FAIL-CLOSED, not "assume 1". Assuming 1 is precisely what accepts a stale
	# receipt on every re-run.
	_a "UNMEASURED" "$(PROOFS_DIR="$c/proofs" RUN_ID=777 JOBS_JSON="$c/jobs.json" teardown_outcome aws 2>/dev/null)" \
		"(V11) an unset RUN_ATTEMPT accepts nothing rather than defaulting to attempt 1"
	_a "1" "$(PROOFS_DIR="$c/proofs" RUN_ID=777 JOBS_JSON="$c/jobs.json" teardown_outcome aws 2>&1 >/dev/null | grep -c 'RUN_ATTEMPT is unset')" \
		"(V11) …and it says so, once, rather than degrading in silence"

	# (V12) A GATE-OFF LEG IS `inert`, NOT `UNMEASURED`.
	#
	#       `Guaranteed teardown` is `if: steps.gate.outputs.run == 'true' && always()`, so an
	#       unwired cloud's step concludes `skipped`. It fell through to UNMEASURED, and that
	#       banner asserts the money signal is silently off — permanently, about a cloud that has
	#       never touched an account. "Nothing ran" and "nobody measured" are different claims and
	#       UNMEASURED exists to keep them apart.
	c="$tmp/v12-gate-off"
	write_gate_off "$c/proofs" alibaba 777 1
	write_jobs_steps "$c/jobs.json" alibaba skipped success
	_a "inert" "$(PROOFS_DIR="$c/proofs" RUN_ID=777 RUN_ATTEMPT=1 JOBS_JSON="$c/jobs.json" teardown_outcome alibaba)" \
		"(V12) a skipped teardown step on a gate-off leg is inert, not UNMEASURED"
	_a "|hetzner aws gcp azure alibaba|0" "$(CASE_MATRIX=success _derive "$c")" \
		"(V12) …the leg is still a plain SKIP and no red is filed"
	_a "" "$(_state "$c/out" TEARDOWN_UNMEASURED)" \
		"(V12) …and it is NOT accused of a broken measurement pipeline"
	_a "0" "$(grep -c 'No post-teardown cloud measurement' "$c/out/summary.md")" \
		"(V12) …so the banner that says this pipeline is broken does not fire on a cloud that never ran"

	# (V9) THE VERDICT'S WEIGHT. A residual finding is loud and does NOT rewrite PASS/FAIL — the
	#      issue's own preference, and the same orthogonality #2330 established. A cleanup defect
	#      filed under a provisioning title is read as a provisioning defect.
	c="$tmp/v9-green-but-residual"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" success applied
	write_jobs_steps "$c/jobs.json" aws success success
	write_verdict "$c/proofs/e2e-teardown-verify-aws-777" aws "nightly-777-1" 1
	_a "|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=success _derive "$c")" \
		"(V9) the leg still PASSES — a residual finding is a separate axis, not a verdict"
	_a "aws" "$(_state "$c/out" RESIDUAL)" \
		"(V9) …and the money finding is still reported on a green night"

	# ── A PASS bundle is not a PASS leg (#2512 · #2631 · #2640 · #2657) ─────────────────────────────
	# `Capture proof` is step 33 of the provision job; `Guaranteed teardown` is 38 and the `CLI-only
	# demo bar` is 39. So a leg can write `outcome: success`, have that bundle read and ledgered, and
	# STILL end on a red job. Four nights ran exactly that shape — 32816061207 (azure, floor),
	# 32878485034 / 32883521925 / 32886071207 (hetzner; byo, addons, day2) — each with the demo bar as
	# the ONLY failed step, and each producing a `matrix RED (<dim> · no per-leg proof)` issue in the
	# same rollup job whose log says `recorded: PASS → e2e-proof-<cloud>-<run>`.
	#
	# The cases below pin BOTH directions, because a fix that reds every green leg is worse than the
	# bug: P1 and P2b are the same fixture with ONE byte of difference, the job conclusion.
	local step_bar="CLI-only demo bar (reachability — no cloud, no spend)"

	# (P1) PASS bundle + `failure` job ⇒ RED, attributed to its cloud, with the step named.
	c="$tmp/p1-post-capture-red"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-08-25T060000Z" aws "nightly-777-1" success applied
	write_jobs_post_capture "$c/jobs.json" aws failure "$step_bar"
	_a "aws|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=failure _derive "$c")" \
		"(P1) a PASS bundle whose JOB conclusion is 'failure' is RED — the state that had no name (#2512)"
	_a "aws" "$(_state "$c/out" POST_CAPTURE)" \
		"(P1) state.env names it as a red BELOW the proof window, not as a provisioning failure"
	# The whole point of attributing it: the matrix fallback must NOT fire, because the red now has
	# a cloud's name on it. On all four real nights it did fire, and said the opposite of the truth.
	_a "absent" "$([ -e "$c/out/issue-red-matrix.title" ] && echo present || echo absent)" \
		"(P1) no 'matrix RED (… · no per-leg proof)' is filed once the red is attributed to its cloud"
	_a "e2e nightly: aws RED (floor · after proof capture)" "$(cat "$c/out/issue-red-aws.title")" \
		"(P1) its own title, so it cannot dedup onto the provisioning red or onto the matrix fallback"
	_a "1" "$(grep -cF "$step_bar" "$c/out/issue-red-aws.md")" \
		"(P1) the FAILING STEP NAME is in the body — that step is the entire diagnosis"
	_a "1" "$(grep -c 'Do not start at the deploy spine' "$c/out/issue-red-aws.md")" \
		"(P1) and the body says where NOT to start, because provisioning is provably fine"
	_a "$step_bar" "$(cat "$c/out/failed-steps-aws.txt")" \
		"(P1) failed-steps-aws.txt carries the step for the downstream notification step"
	# The ledger measures provisioning parity and provisioning PASSED. Downgrading this row because a
	# step below the capture failed would erase a real, captured proof.
	_a "aws	PASS	aws: verdict for nightly-777-1	e2e-proof-aws-777" \
		"$(cat "$c/out/ledger.tsv")" \
		"(P1) the parity ledger keeps its PASS row — and exactly one row, not a PASS plus a FAIL"
	_a "1" "$(grep -c '^| aws | FAIL | provisioned OK (bundle PASS) but the JOB went red AFTER the capture' "$c/out/summary.md")" \
		"(P1) the leg's own table row is FAIL and says why the two verdicts disagree"
	_a "1" "$(grep -c 'Red BELOW the proof window' "$c/out/summary.md")" \
		"(P1) and a standalone block survives someone scanning only the prose"

	# (P2) PASS bundle + `success` job ⇒ PASS. Same payload shape, same steps, green conclusion.
	c="$tmp/p2-green-job"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-08-25T060000Z" aws "nightly-777-1" success applied
	write_jobs_post_capture "$c/jobs.json" aws success
	_a "|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=success _derive "$c")" \
		"(P2) a PASS bundle whose job also PASSED stays green — the fix must not red every leg"
	_a "" "$(_state "$c/out" POST_CAPTURE)" "(P2) and is not listed as a red below the proof window"
	_a "absent" "$([ -e "$c/out/issue-red-aws.title" ] && echo present || echo absent)" \
		"(P2) no red issue is filed for a green leg"

	# (P2b) The SAME fixture as P1 with only the job conclusion flipped, matrix result held at
	#       `failure`. This is the one-variable pin: nothing else about the leg changed, so any
	#       difference in the aws verdict is attributable to the conclusion and to nothing else.
	c="$tmp/p2b-one-variable"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-08-25T060000Z" aws "nightly-777-1" success applied
	write_jobs_post_capture "$c/jobs.json" aws success "$step_bar"
	_a "matrix|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=failure _derive "$c")" \
		"(P2b) flipping ONLY the job conclusion moves the red off aws — the leg is no longer red"
	_a "" "$(_state "$c/out" POST_CAPTURE)" "(P2b) POST_CAPTURE is driven by the conclusion, not by the presence of a failed step"
	_a "1" "$(grep -c '^| aws | PASS |' "$c/out/summary.md")" "(P2b) the aws row reads PASS"

	# ── A full cloud region is not a product regression (#9543) ────────────────────────────────────
	# The azure full bar lost runs 47315731817 and 50018272929 (both attempts) to one Postgres
	# Flexible Server that swedencentral had no capacity for, and each was filed as a red. The runner
	# now prints CAPACITY_VERDICT_BANNER for a deploy that FAILED on capacity after its one retry, and
	# capture-proof.sh copies it into the bundle's summary.txt. Keyed on that line ONLY: the provider's
	# code also appears in ordinary runner output (the ORPHAN RISK line, the raw error), and that alone
	# must not turn a red green-ish — K2 is the same fixture with only the banner removed.
	local cap_banner="DEPLOY FAILED ON CLOUD CAPACITY: the cloud region is out of capacity for this size; try another size, zone or region (azure RegionalAllocationFailed on module.azure_db[0].azurerm_postgresql_flexible_server.this[0]) (attempts: 2)"
	local cap_orphan="ORPHAN RISK (likely): apply failed AFTER the cloud accepted the create (an asynchronous create/allocation failure) (module.azure_db[0].azurerm_postgresql_flexible_server.this[0]). Status: RegionalAllocationFailed"

	# (K1) A failed azure bundle whose runner said CLOUD CAPACITY ⇒ CAPACITY, no red, no matrix red.
	c="$tmp/k1-capacity"
	write_summary "$c/proofs/e2e-proof-azure-777/2026-12-17T093724Z" azure "nightly-777-1" failure applying
	printf '%s\n%s\n' "$cap_orphan" "$cap_banner" >"$c/proofs/e2e-proof-azure-777/2026-12-17T093724Z/summary.txt"
	write_jobs "$c/jobs.json" azure=failure
	_a "|hetzner aws gcp alibaba|1" "$(CASE_MATRIX=failure _derive "$c")" \
		"(K1) a deploy that failed on cloud capacity is not a red leg, and the matrix fallback does not fire"
	_a "azure" "$(_state "$c/out" CAPACITY)" "(K1) state.env names it as a capacity leg"
	_a "absent absent" "$([ -e "$c/out/issue-red-azure.title" ] && echo present || echo absent) $([ -e "$c/out/issue-red-matrix.title" ] && echo present || echo absent)" \
		"(K1) no red issue is filed — neither against azure nor as an unattributed matrix red"
	_a "1" "$(grep -c '^| azure | CAPACITY | cloud out of capacity — not a product regression: the cloud region is out of capacity for this size; try another size, zone or region (azure RegionalAllocationFailed' "$c/out/summary.md")" \
		"(K1) its table row says CAPACITY and quotes the runner's own verdict"
	_a "1" "$(grep -c 'Cloud OUT OF CAPACITY: azure' "$c/out/summary.md")" "(K1) and a standalone block says it is not green either"
	_a "azure	BLOCKED" "$(cut -f1,2 "$c/out/ledger.tsv")" "(K1) the parity ledger records BLOCKED, never PASS"
	_a "azure=CAPACITY" "$(jq -r '[.legs[] | select(.cloud == "azure") | "\(.cloud)=\(.status)"] | join(" ")' "$c/out/verdicts.json")" \
		"(K1) verdicts.json carries CAPACITY, so B9 cannot read the leg as green"

	# (K2) K1 without the banner: the capacity CODE is in the summary, the runner's verdict is not.
	c="$tmp/k2-code-without-verdict"
	write_summary "$c/proofs/e2e-proof-azure-777/2026-12-17T093724Z" azure "nightly-777-1" failure applying
	printf '%s\n' "$cap_orphan" >"$c/proofs/e2e-proof-azure-777/2026-12-17T093724Z/summary.txt"
	write_jobs "$c/jobs.json" azure=failure
	_a "azure|hetzner aws gcp alibaba|1" "$(CASE_MATRIX=failure _derive "$c")" \
		"(K2) a capacity code without the runner's verdict line stays a red — only the decision counts"
	_a "" "$(_state "$c/out" CAPACITY)" "(K2) and is not listed as a capacity leg"

	# ── The change gate CARRIES a green it did not re-run (founder ruling 2026-12-22) ───────────────
	# (G1) The exact bundle e2e-nightly.yml's `Record change-gate skip proof` writes, as
	#      download-artifact leaves it: CARRIED, not a red, not an inert leg, no new ledger row.
	c="$tmp/g1-carried"
	mkdir -p "$c/proofs/e2e-proof-aws-777"
	printf '{ "provider": "aws", "run_tag": "nightly-777-1", "outcome": "unchanged", "emitted_by": "change-gate",\n  "verdict": "aws: NOT RE-RUN — nothing that affects aws changed since green run 4242", "green_sha": "%s", "green_run_id": "4242" }\n' \
		"0123456789abcdef0123456789abcdef01234567" >"$c/proofs/e2e-proof-aws-777/provision-summary.json"
	write_jobs "$c/jobs.json" aws
	_a "|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=success _derive "$c")" \
		"(G1) a change-gate carry is neither a red nor an inert leg"
	_a "aws" "$(_state "$c/out" CARRIED)" "(G1) state.env names it as carried"
	_a "aws=CARRIED" "$(jq -r '[.legs[] | select(.cloud == "aws") | "\(.cloud)=\(.status)"] | join(" ")' "$c/out/verdicts.json")" \
		"(G1) verdicts.json carries CARRIED, which B9 reads as green"
	_a "0" "$(grep -c '^aws' "$c/out/ledger.tsv" 2>/dev/null || true)" "(G1) no parity-ledger row: nothing ran, so nothing new is proven"
	_a "1" "$(grep -c 'Not re-run, green CARRIED: aws' "$c/out/summary.md")" "(G1) the summary says it was carried, not run"
	# (G2) The same bundle without a full green sha is not provably the gate's: a red, never a carry.
	c="$tmp/g2-carried-forged"
	mkdir -p "$c/proofs/e2e-proof-aws-777"
	printf '{ "provider": "aws", "run_tag": "nightly-777-1", "outcome": "unchanged", "emitted_by": "change-gate",\n  "verdict": "aws: x", "green_sha": "deadbeef", "green_run_id": "4242" }\n' \
		>"$c/proofs/e2e-proof-aws-777/provision-summary.json"
	write_jobs "$c/jobs.json" aws
	_a "aws|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=success _derive "$c")" \
		"(G2) an unchanged bundle the gate did not provably write stays a red"
	_a "" "$(_state "$c/out" CARRIED)" "(G2) and is not listed as carried"
	# (G3) …and one naming ANOTHER run is not this run's carry either.
	c="$tmp/g3-carried-other-run"
	mkdir -p "$c/proofs/e2e-proof-aws-777"
	printf '{ "provider": "aws", "run_tag": "nightly-776-1", "outcome": "unchanged", "emitted_by": "change-gate",\n  "verdict": "aws: x", "green_sha": "0123456789abcdef0123456789abcdef01234567", "green_run_id": "4242" }\n' \
		>"$c/proofs/e2e-proof-aws-777/provision-summary.json"
	write_jobs "$c/jobs.json" aws
	_a "" "$(CASE_MATRIX=success _derive "$c" >/dev/null; _state "$c/out" CARRIED)" "(G3) a carry stamped for another run is not this run's"

	# (K3) A capacity leg and an ordinary red on the same night: the red is still filed, alone.
	c="$tmp/k3-capacity-and-red"
	write_summary "$c/proofs/e2e-proof-azure-777/2026-12-17T093724Z" azure "nightly-777-1" failure applying
	printf '%s\n' "$cap_banner" >"$c/proofs/e2e-proof-azure-777/2026-12-17T093724Z/summary.txt"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-12-17T093724Z" aws "nightly-777-1" failure planning
	write_jobs "$c/jobs.json" azure=failure aws=failure
	_a "aws|hetzner gcp alibaba|2" "$(CASE_MATRIX=failure _derive "$c")" \
		"(K3) the ordinary red is still red; the capacity leg is not"
	_a "azure" "$(_state "$c/out" CAPACITY)" "(K3) and the capacity leg is named on its own"

	# ── `unknown` is a THIRD answer and must render as itself ──────────────────────────────────────
	# job_conclusion returns `unknown` when it could not ask: no payload, an unreadable one, no job
	# named `(<cloud>)`, or a job still running with a null conclusion. It must not collapse into
	# either verdict — and when it leaves the matrix red unattributable, the fallback must say THAT,
	# not reuse "no cloud produced a bundle". That sentence is #2512's lie; reusing it here would
	# reintroduce the bug under a new branch: a guard's "nothing found" has to differ from "nothing
	# wrong".
	local t_unattributed=""

	# (P3a) The payload is readable and has provision jobs — just not one for this cloud. hetzner is
	#       gate-off (so the payload is not "broken" and hetzner itself stays inert).
	c="$tmp/p3a-no-job-for-cloud"
	write_gate_off "$c/proofs" hetzner 777 1
	write_summary "$c/proofs/e2e-proof-aws-777/2026-08-25T060000Z" aws "nightly-777-1" success applied
	write_jobs "$c/jobs.json" hetzner=success
	_a "matrix|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=failure _derive "$c")" \
		"(P3a) no job named '(aws)' ⇒ unknown ⇒ the leg is NOT invented red, and the matrix red is unattributed"
	t_unattributed="$(cat "$c/out/issue-red-matrix.title")"
	_a "e2e nightly: matrix RED (floor · every leg PASSED)" "$t_unattributed" \
		"(P3a) the degraded case gets its OWN title — it is a different claim from 'no per-leg proof'"
	_a "1" "$(grep -c 'that cross-check could not answer' "$c/out/issue-red-matrix.md")" \
		"(P3a) the body says the cross-check could not answer, not that no bundle exists"
	_a "0" "$(grep -c 'without producing a per-leg proof bundle' "$c/out/issue-red-matrix.md")" \
		"(P3a) and it does NOT repeat the assertion that four real issues got wrong"
	_a "1" "$(grep -c '^| (matrix) | FAIL | matrix red, but every leg that ran left a PASS bundle: aws' "$c/out/summary.md")" \
		"(P3a) the summary row names the legs that passed instead of claiming none did"

	# (P3b) The job EXISTS and is still running — Actions reports `conclusion: null`. Absence of a
	#       conclusion is not a conclusion of success.
	c="$tmp/p3b-null-conclusion"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-08-25T060000Z" aws "nightly-777-1" success applied
	printf '{"jobs":[{"name":"Provision + verify + teardown (real cloud) (aws)","conclusion":null},{"name":"Nightly verdict rollup (5-cloud table + dedup issue)","conclusion":"success"}]}\n' >"$c/jobs.json"
	_a "matrix|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=failure _derive "$c")" \
		"(P3b) a null conclusion is unknown, never a silent PASS and never an invented red"
	_a "$t_unattributed" "$(cat "$c/out/issue-red-matrix.title")" \
		"(P3b) it renders the same degraded case as P3a"
	# The body enumerates the causes, and P3a/P3b/P3c are three of the four. A reader who is told
	# "the cross-check could not answer" and NOT told what could cause that has to go and read the
	# script; the list is what makes the degraded issue actionable instead of merely honest.
	_a "1" "$(grep -c 'null conclusion (still running)' "$c/out/issue-red-matrix.md")" \
		"(P3b) the body names the null-conclusion cause this fixture actually exercises"

	# (P3c) NO jobs payload at all — the file was never fetched. job_conclusion's readability guard.
	c="$tmp/p3c-no-payload"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-08-25T060000Z" aws "nightly-777-1" success applied
	mkdir -p "$c"
	_a "matrix|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=failure _derive "$c")" \
		"(P3c) an absent jobs payload is unknown too — the guard reads the file, it does not assume one"
	_a "$t_unattributed" "$(cat "$c/out/issue-red-matrix.title")" "(P3c) same degraded rendering"

	# (P3d) THE TWO FALLBACK TITLES MUST DIFFER, and the surviving "no per-leg proof" body must now
	#       say what it is reserved for. The title IS the dedup key: if these two collided, the
	#       degraded case would re-open #2512's wrong body under #2512's own title.
	_a "differ" "$([ "$t_unattributed" != "$(cat "$tmp/matrix/out/issue-red-matrix.title")" ] && echo differ || echo COLLIDE)" \
		"(P3d) 'every leg PASSED' and 'no per-leg proof' cannot dedup onto one issue"
	_a "1" "$(grep -c 'This title is now reserved for legs that left NO bundle' "$tmp/matrix/out/issue-red-matrix.md")" \
		"(P3d) the genuine no-bundle body states what it is NOT, so the next reader is not sent hunting"

	# (P4) `cancelled` is not `failure`. A cancelled job is a human or a timeout; it does not
	#      aggregate to MATRIX_RESULT=failure, and filing a red for it every time somebody cancels a
	#      run trains the signal into noise.
	c="$tmp/p4-cancelled"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-08-25T060000Z" aws "nightly-777-1" success applied
	write_jobs_post_capture "$c/jobs.json" aws cancelled
	_a "|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=success _derive "$c")" \
		"(P4) a CANCELLED job on a passing bundle is not red — only 'failure' is"
	_a "" "$(_state "$c/out" POST_CAPTURE)" "(P4) and it is not a red below the proof window either"

	# (P4b) #9988: a job CANCELLED before it wrote any summary (run 51666865612, aws cancelled 4s in).
	#       It used to fall into "matrix job produced no readable explicit summary" and file
	#       "aws RED (day2)". Cancelled-without-bundle is no verdict: not red, not green.
	c="$tmp/p4b-cancelled-no-summary"
	mkdir -p "$c/proofs"
	write_jobs "$c/jobs.json" aws=cancelled
	_a "|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=cancelled _derive "$c")" \
		"(P4b) a job cancelled before any summary files no red and is not an unwired SKIP"
	_a "aws" "$(_state "$c/out" CANCELLED)" "(P4b) state.env names it as cancelled"
	_a "" "$(_state "$c/out" JOB_NO_SUMMARY)" "(P4b) and not as a job that failed to report"
	_a "aws=CANCELLED:INCONCLUSIVE" "$(jq -r '[.legs[] | select(.cloud == "aws") | "\(.cloud)=\(.status):\(.outcome)"] | join(" ")' "$c/out/verdicts.json")" \
		"(P4b) verdicts.json carries CANCELLED/INCONCLUSIVE, so B9 cannot read the leg as green"
	_a "0" "$(wc -l <"$c/out/ledger.tsv" | tr -d ' ')" "(P4b) no parity-ledger row: nothing was measured"

	# (P4c) The guard is the CANCEL, not the missing summary: the same layout with a `failure` job is
	#       still the fail-closed "ran, no summary" red (fixture 4's rule).
	c="$tmp/p4c-failed-no-summary"
	mkdir -p "$c/proofs"
	write_jobs "$c/jobs.json" aws=failure
	_a "aws|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=failure _derive "$c")" \
		"(P4c) a FAILED job with no summary is still red"
	_a "" "$(_state "$c/out" CANCELLED)" "(P4c) and is not listed as cancelled"

	# (P5) The job is red and the payload names NO failed step — a `Set up job` or post-step failure,
	#      neither of which lands in `steps[]` with a `failure` conclusion. We CAN ask here (P3 covers
	#      "could not ask"), so this is a real answer and must be rendered as one. A blank where a
	#      cause belongs reads as "no cause" — which is the mistake this whole PR exists to undo.
	c="$tmp/p5-no-failed-step"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-08-25T060000Z" aws "nightly-777-1" success applied
	write_jobs_post_capture "$c/jobs.json" aws failure
	_a "aws|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=failure _derive "$c")" \
		"(P5) a red job with no failed step listed is still a red leg"
	# shellcheck disable=SC2016  # single-quoted ON PURPOSE: the backticks are literal characters in
	# the sentence the script writes, and the assertion is that it writes exactly that sentence.
	_a 'none — the job list marks no step `failure` (set-up or post step?)' \
		"$(cat "$c/out/failed-steps-aws.txt")" \
		"(P5) 'no step is marked failed' is stated in words, not left blank"
	# Paired ON PURPOSE, and the positive half comes first. A lone `grep -c … = 0` passes just as
	# happily when the line it is policing has been renamed out of existence — a "nothing found"
	# branch that cannot tell itself from "nothing wrong", which is the very defect this PR removes.
	# The positive assertion is what makes the negative one mean something.
	_a "1" "$(grep -c 'jobs API: \*\*none — the job list marks no step' "$c/out/issue-red-aws.md")" \
		"(P5) the body renders the sentence INSIDE the bold where the cause belongs"
	_a "0" "$(grep -c 'jobs API: \*\*\*\*' "$c/out/issue-red-aws.md")" \
		"(P5) …and never an EMPTY bold there"

	# (P6) Several steps below the capture failed. All of them are named, joined — reading one and
	#      guessing at the rest is how a two-cause red gets closed on one fix.
	c="$tmp/p6-two-failed-steps"
	write_summary "$c/proofs/e2e-proof-aws-777/2026-08-25T060000Z" aws "nightly-777-1" success applied
	write_jobs_post_capture "$c/jobs.json" aws failure "Scrub the runner log before upload" "$step_bar"
	_a "aws|hetzner gcp azure alibaba|1" "$(CASE_MATRIX=failure _derive "$c")" "(P6) two steps below the capture failed ⇒ still one red leg"
	_a "Scrub the runner log before upload, $step_bar" \
		"$(cat "$c/out/failed-steps-aws.txt")" "(P6) every failed step below the capture is named, not just the first"

	# (P7) A post-capture red and an ORDINARY provisioning red on the same night. POST_CAPTURE must be
	#      a strict subset of REDS, and the two must get different titles — collapsing them would
	#      dedup two unrelated causes onto one issue, which is #1755's mistake in a new place.
	c="$tmp/p7-mixed-reds"
	write_summary "$c/proofs/e2e-proof-aws-777/s" aws "nightly-777-1" success applied
	write_summary "$c/proofs/e2e-proof-gcp-777/s" gcp "nightly-777-1" failure applying
	printf '{"jobs":[{"name":"Provision + verify + teardown (real cloud) (aws)","conclusion":"failure","steps":[{"name":"%s","conclusion":"failure"}]},{"name":"Provision + verify + teardown (real cloud) (gcp)","conclusion":"failure"},{"name":"Nightly verdict rollup (5-cloud table + dedup issue)","conclusion":"success"}]}\n' \
		"$step_bar" >"$c/jobs.json"
	_a "aws gcp|hetzner azure alibaba|2" "$(CASE_MATRIX=failure _derive "$c")" \
		"(P7) both reds are reported — the post-capture one does not swallow or hide the other"
	_a "aws" "$(_state "$c/out" POST_CAPTURE)" \
		"(P7) POST_CAPTURE is a STRICT subset: only the leg whose bundle passed is in it"
	_a "e2e nightly: gcp RED (floor)" "$(cat "$c/out/issue-red-gcp.title")" \
		"(P7) the ordinary provisioning red keeps the plain title"
	_a "differ" \
		"$([ "$(cat "$c/out/issue-red-gcp.title")" != "$(cat "$c/out/issue-red-aws.title")" ] && echo differ || echo COLLIDE)" \
		"(P7) and the two causes cannot dedup onto one issue"
	# The ledger disagrees with the table for aws and agrees for gcp — deliberately, and this is the
	# only run shape where that happens. Pinned so a later 'simplification' cannot quietly align them.
	_a "aws	PASS
gcp	FAIL" "$(cut -f1,2 "$c/out/ledger.tsv")" \
		"(P7) the parity ledger keeps aws PASS while the table calls it FAIL — two different questions"

	# ── THE SCORED SET IS THE CATALOG'S (#6959). ──
	#
	# (C0) The REAL catalog, against an INDEPENDENT reader. test/e2e/generated/programme.json's
	#      `clouds` is written by Go (`Catalog.OfferedProviders` ∩ `Providers`, TestProgrammeExport),
	#      not by this file's jq, so agreement is two implementations meeting — not a value compared
	#      with itself. A drift in either is a red here.
	local root real want
	root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
	real="$(offered_clouds "$root/packages/core/catalog/catalog.json" 2>&1)"
	want="$(jq -r '.clouds | join(" ")' "$root/test/e2e/generated/programme.json" 2>/dev/null || echo "<unreadable programme.json>")"
	_a "$want" "$real" "(C0) the real catalog's scored set equals the Go mirror's \`clouds\`"
	_a "PRESENT" "$(in_list "$real" alibaba && echo PRESENT || echo absent)" \
		"(C0) …and alibaba, offered again by decision D7 (PROGRAMME.md, 2026-12-10), is scored"

	# (C1) A RETIRED cloud leaves the score. The fixture is the five-cloud world with alibaba marked
	#      hidden and NOTHING else changed: no alibaba leg ran (it is off the schedule), all four
	#      offered legs passed. Coverage is 4 of 4, not 4 of 5, and alibaba is not an inert leg.
	local retired_catalog="$tmp/catalog-retired.json"
	write_catalog "$retired_catalog" hetzner=available aws=available gcp=available azure=available alibaba=hidden
	c="$tmp/c1-retired"
	for p in hetzner aws gcp azure; do write_summary "$c/proofs/$p/stamp" "$p" "nightly-777-1" success; done
	write_jobs "$c/jobs.json" hetzner=success aws=success gcp=success azure=success
	_a "||4" "$(CASE_CATALOG="$retired_catalog" CASE_MATRIX=success _derive "$c")" \
		"(C1) a retired cloud is not an inert leg: every offered leg green ⇒ no skips"
	_a "4" "$(_state "$c/out" TOTAL)" "(C1) TOTAL is the catalog's count (4), not the old literal 5"
	_a "e2e nightly: 0 of 4 clouds are not enabled" "$(_state "$c/out" COV_TITLE)" \
		"(C1) the coverage title counts offered clouds only"
	_a "0" "$(grep -c '^| alibaba |' "$c/out/summary.md")" "(C1) no table row for a retired cloud that did not run"
	_a "1" "$(grep -c '4/4 clouds enabled' "$c/out/summary.md")" "(C1) the summary says 4/4"

	# (C2) A retired cloud DISPATCHED BY HAND and red. Its verdict must still be derived and filed —
	#      dropping it because it is unscored would make a dispatched red invisible — but it is
	#      outside the count, and the four offered clouds (no leg this run) are the inert ones.
	c="$tmp/c2-dispatched-red"
	write_summary "$c/proofs/e2e-proof-alibaba-777/s" alibaba "nightly-777-1" failure applying
	write_jobs "$c/jobs.json" alibaba
	_a "alibaba|hetzner aws gcp azure|0" "$(CASE_CATALOG="$retired_catalog" _derive "$c")" \
		"(C2) a dispatched retired cloud's red is still a red, and still outside the count"
	_a "4" "$(_state "$c/out" TOTAL)" "(C2) …TOTAL stays the offered count"
	_a "e2e nightly: alibaba RED (floor)" "$(cat "$c/out/issue-red-alibaba.title" 2>/dev/null)" \
		"(C2) …and its red issue is rendered"
	_a "1" "$(grep -c '^| alibaba | FAIL | .*not scored' "$c/out/summary.md")" \
		"(C2) …and its row says it is not scored"

	# (C3) A retired cloud dispatched with its gate OFF: an inert, unscored leg. Not in SKIPS — the
	#      coverage issue's "needs" table is for offered clouds — and not a red.
	c="$tmp/c3-dispatched-gate-off"
	write_gate_off "$c/proofs" alibaba 777 1
	write_jobs "$c/jobs.json" alibaba=success
	_a "|hetzner aws gcp azure|0" "$(CASE_CATALOG="$retired_catalog" CASE_MATRIX=success _derive "$c")" \
		"(C3) an unscored gate-off leg is neither a skip nor a red"
	_a "0" "$(grep -c '| alibaba |' "$c/out/issue-body-coverage.md")" \
		"(C3) …and the coverage issue does not ask anyone to wire a retired cloud"

	# (C4) A cloud the catalog NEWLY offers is scored with no edit here, and the coverage issue still
	#      names it (the `*)` row) rather than silently dropping a row it has no copy for.
	c="$tmp/c4-new-cloud"
	local new_catalog="$tmp/catalog-new.json"
	write_catalog "$new_catalog" hetzner=available aws=available oracle=available
	write_summary "$c/proofs/aws/stamp" aws "nightly-777-1" success
	write_jobs "$c/jobs.json" aws=success
	_a "|hetzner oracle|1" "$(CASE_CATALOG="$new_catalog" CASE_MATRIX=success _derive "$c")" \
		"(C4) a newly offered cloud is scored from the catalog alone"
	_a "1" "$(grep -c '^| oracle |' "$c/out/issue-body-coverage.md")" \
		"(C4) …and the coverage issue names it"

	# (C5–C8) THE FAILURE BRANCH IS THE MAIN BRANCH. Each unreadable catalog must REFUSE: exit 2,
	#      an ::error:: naming REFUSED, and NO state.env — because the workflow sources state.env and
	#      posts from it, and any state.env at all (0/0, or the old five) is a score over a set nobody
	#      read. A zero here would read as "nothing to prove"; a pass as "everything proven".
	printf '{not json' >"$tmp/catalog-garbage.json"
	write_catalog "$tmp/catalog-none-offered.json" alibaba=hidden aws=hidden
	printf '{"version":1,"providers":[{"slug":"aws"}]}\n' >"$tmp/catalog-no-live.json"
	# _derive_rc <case-dir> <catalog> — derive() against that catalog; echoes its exit status, with
	# its output in <case-dir>/stdout. A function, like _derive, so the subshell stays isolated.
	_derive_rc() {
		(
			CATALOG="$2" PROOFS_DIR="$1/proofs" OUT_DIR="$1/out" JOBS_JSON="$1/jobs.json" \
				RUN_ID=777 RUN_ATTEMPT=1 MATRIX_RESULT=success RUN_URL="http://x" E2E_DIMENSION=floor \
				derive >"$1/stdout" 2>&1
		)
		echo "$?"
	}
	local label cat_path rc
	for label in missing garbage none-offered no-live; do
		case "$label" in
		missing) cat_path="$tmp/does-not-exist.json" ;;
		*) cat_path="$tmp/catalog-${label}.json" ;;
		esac
		c="$tmp/c-refuse-${label}"
		write_summary "$c/proofs/aws/stamp" aws "nightly-777-1" success
		write_jobs "$c/jobs.json" aws=success
		rc="$(_derive_rc "$c" "$cat_path")"
		_a "2" "$rc" "(C-refuse ${label}) an unreadable catalog exits 2"
		_a "1" "$(grep -c '::error::nightly-rollup REFUSED' "$c/stdout")" "(C-refuse ${label}) …and says REFUSED"
		_a "absent" "$([ -e "$c/out/state.env" ] && echo PRESENT || echo absent)" \
			"(C-refuse ${label}) …and writes no state.env for the workflow to post"
	done
	_a "" "$(offered_clouds "$tmp/catalog-garbage.json" 2>/dev/null)" \
		"(C-refuse) offered_clouds prints NOTHING on stdout when it refuses — never a partial list"

	# ── Outcome classes, the capacity region, and the quarantine ledger ─────────────────────────────
	# (R1) A capacity leg names the region the cloud was full in — the retry step must not go back there.
	c="$tmp/r1-capacity-region"
	write_summary "$c/proofs/e2e-proof-azure-777/2026-12-17T093724Z" azure "nightly-777-1" failure applying
	printf '%s\n' "$cap_banner" >"$c/proofs/e2e-proof-azure-777/2026-12-17T093724Z/summary.txt"
	write_jobs "$c/jobs.json" azure=failure
	CASE_MATRIX=failure _derive "$c" >/dev/null
	_a "azure=eu-x" "$(_state "$c/out" CAPACITY_REGIONS)" "(R1) CAPACITY_REGIONS carries the bundle's own region"
	_a "azure=INCONCLUSIVE" "$(jq -r '[.legs[] | select(.cloud == "azure") | "\(.cloud)=\(.outcome)"] | join(" ")' "$c/out/verdicts.json")" \
		"(R1) verdicts.json reads a capacity leg as INCONCLUSIVE — neither PASS nor FAIL"

	# The quarantine fixtures: one FAIL leg (aws), a ledger written per case, a pinned clock.
	local qf="$tmp/quarantine.json"
	_qcase() { # <case-name> <ledger-json> → derive one red aws leg against that ledger
		# Runs inside $( ), so it cannot set the caller's $c — each call site sets c="$tmp/<name>" first.
		c="$tmp/$1"
		write_summary "$c/proofs/e2e-proof-aws-777/2026-08-25T060000Z" aws "nightly-777-1" failure applying
		write_jobs "$c/jobs.json" aws=failure
		printf '%s' "$2" >"$qf"
		QUARANTINE_FILE="$qf" QUARANTINE_TODAY=2026-12-22 CASE_MATRIX=failure _derive "$c"
	}
	local q_ok='{"entries":[{"cloud":"aws","dimension":"floor","owner":"lane-x","issue":"#1","expires":"2026-12-31","reason":"flaky ENI drain"}]}'

	# (Q1) An unexpired entry for this cloud and dimension ⇒ QUARANTINED: no red, no issue, no matrix red.
	c="$tmp/q1"
	_a "|hetzner gcp azure alibaba|1" "$(c="$tmp/q1"; _qcase q1 "$q_ok")" \
		"(Q1) a quarantined FAIL leaves REDS empty, and the matrix fallback does not claim it"
	_a "aws" "$(_state "$c/out" QUARANTINED)" "(Q1) state.env names it QUARANTINED"
	_a "absent absent" "$([ -e "$c/out/issue-red-aws.title" ] && echo present || echo absent) $([ -e "$c/out/issue-red-matrix.title" ] && echo present || echo absent)" \
		"(Q1) no red issue is filed against aws or as a matrix red"
	_a "1" "$(grep -c '^| aws | QUARANTINED | quarantined (owner lane-x, #1, until 2026-12-31)' "$c/out/summary.md")" \
		"(Q1) the row says QUARANTINED and names owner, issue and expiry"
	_a "aws	FAIL" "$(cut -f1,2 "$c/out/ledger.tsv")" "(Q1) the parity ledger still records FAIL — quarantine hides nothing there"
	_a "aws=QUARANTINED" "$(jq -r '[.legs[] | select(.cloud == "aws") | "\(.cloud)=\(.outcome)"] | join(" ")' "$c/out/verdicts.json")" \
		"(Q1) verdicts.json outcome is QUARANTINED"

	# (Q2) The same entry, expired yesterday ⇒ an ordinary red. An expiry is what stops a flake hiding for good.
	_a "aws|hetzner gcp azure alibaba|1" "$(c="$tmp/q2"; _qcase q2 "${q_ok/2026-12-31/2026-12-21}")" \
		"(Q2) an EXPIRED entry quarantines nothing — the leg is red again"
	# (Q3) Another dimension's entry does not cover this one.
	_a "aws|hetzner gcp azure alibaba|1" "$(c="$tmp/q3"; _qcase q3 "${q_ok/\"floor\"/\"full\"}")" \
		"(Q3) a quarantine is per dimension — a full-bar entry does not hide a floor red"
	# (Q4) No owner ⇒ not a quarantine. Ownership is the whole point of the rule.
	_a "aws|hetzner gcp azure alibaba|1" "$(c="$tmp/q4"; _qcase q4 "${q_ok/\"owner\":\"lane-x\",/}")" \
		"(Q4) an entry without an owner quarantines nothing"
	# (Q5) A ledger that is not {entries:[…]} fails CLOSED: every red stays red.
	_a "aws|hetzner gcp azure alibaba|1" "$(c="$tmp/q5"; _qcase q5 '{"aws":"floor"}')" \
		"(Q5) a malformed quarantine ledger hides nothing"
	# (Q6) The quarantine never touches a PASS or a CAPACITY leg — there is nothing to excuse.
	c="$tmp/q6-capacity-untouched"
	write_summary "$c/proofs/e2e-proof-azure-777/2026-12-17T093724Z" azure "nightly-777-1" failure applying
	printf '%s\n' "$cap_banner" >"$c/proofs/e2e-proof-azure-777/2026-12-17T093724Z/summary.txt"
	write_jobs "$c/jobs.json" azure=failure
	printf '%s' "${q_ok/\"aws\"/\"azure\"}" >"$qf"
	QUARANTINE_FILE="$qf" QUARANTINE_TODAY=2026-12-22 CASE_MATRIX=failure _derive "$c" >/dev/null
	_a "azure|" "$(_state "$c/out" CAPACITY)|$(_state "$c/out" QUARANTINED)" "(Q6) a capacity leg stays CAPACITY under a matching entry"

	# (Q7) The committed ledger itself parses and every entry is complete — a malformed one fails here,
	#      on the PR that wrote it, instead of failing closed silently on a night.
	local repo_q
	repo_q="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/demos/proofs/quarantine.json"
	_a "ok" "$(jq -er '.entries | type == "array" and all(.[]; (.cloud // "") != "" and (.dimension // "") != "" and (.owner // "") != "" and (.issue // "") != "" and ((.expires // "") | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}$")))' "$repo_q" >/dev/null 2>&1 && echo ok || echo BAD)" \
		"(Q7) demos/proofs/quarantine.json is {entries:[{cloud,dimension,owner,issue,expires}]}"

	if [ "$fails" -eq 0 ]; then
		echo "self-test: all passed"
		exit 0
	fi
	echo "self-test: $fails check(s) FAILED" >&2
	exit 1
}

case "${1:-}" in
--self-test) run_self_test ;;
"") derive ;;
*)
	echo "usage: nightly-rollup.sh [--self-test]" >&2
	exit 2
	;;
esac
