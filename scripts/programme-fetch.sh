#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# programme-fetch.sh — capture the LIVE board state that PROGRAMME.md's status half cannot derive
# from the tree, as one committed JSON file.
#
# WHY A SNAPSHOT AND NOT A DIRECT QUERY. `scripts/programme-rollup.mjs` is diff-gated on every PR.
# A diff gate whose input is a live GitHub query is flaky by construction — the same PR would be
# "stale" or "in sync" depending on whether somebody relabelled an issue in the meantime, and every
# PR's status would depend on the board. So the live read happens ONCE, in a cron, and is COMMITTED;
# the rollup then stays a deterministic function of files in the tree.
#
# WHY THIS FILE HAS NO VERDICT LOGIC, AND NO --self-test. It is a `gh` transport: query, validate
# the reaper artifact's narrow schema, shape, write. Every judgement — what counts as blocked or
# clean, whether a cited issue is closed, how staleness is reported — lives in the rollup, which IS
# self-tested against fixtures. The untestable network half stays mechanical; derivation stays pure.
#
# SECRETS: this writes variable and secret NAMES, never values. `gh variable list` returns values
# for variables (they are not secret) but we deliberately drop them anyway — the rollup only ever
# asks "is this gate wired?", and a committed file in a PUBLIC repo is the wrong place for even a
# non-secret role ARN. `gh secret list` cannot return values at all.
#
# Usage:  scripts/programme-fetch.sh [output-path]
#         GH_REPO=owner/repo scripts/programme-fetch.sh   # override the target repo
#         BACKUP_STATUS_REPO=owner/repo      # where backup-status.yml runs (default alethialabs-io/ops)
#         BACKUP_STATUS_GH_TOKEN=<token>     # a token that can read that repo's runs (default: gh's own auth)
set -euo pipefail

OUT="${1:-docs/testing/programme-snapshot.json}"
REPO="${GH_REPO:-alethialabs-io/alethialabs}"

command -v gh >/dev/null || {
	echo "programme-fetch: gh is required" >&2
	exit 3
}
command -v jq >/dev/null || {
	echo "programme-fetch: jq is required" >&2
	exit 3
}
# The reaper-evidence block below unzips each artifact and hands it to the schema validator, so
# `unzip` and `node` are hard dependencies of this script now — not optional extras. Preflighted
# with gh and jq rather than discovered mid-walk, because their absence there is INDISTINGUISHABLE
# from a malformed artifact: the two `if !` branches print "did not contain exactly …" or "failed
# schema validation" and `continue`, so a machine missing unzip refuses every cloud's evidence
# while blaming the evidence, and the snapshot silently carries stale observations forward.
for tool in unzip node; do
	command -v "$tool" >/dev/null || {
		echo "programme-fetch: $tool is required (the orphan-reaper artifacts are zipped and schema-validated)" >&2
		exit 3
	}
done

# THE REAPER WALK'S CLOUDS ARE THE CATALOG'S (#6959), read here before any network call. The walk
# used to carry its own literal five, so after the catalog retired alibaba it kept waiting on a
# cloud PROGRAMME.md no longer scores — and since the walk stops only once every listed cloud is
# resolved, a cloud that never resolves made it read all 100 runs every time. An unreadable catalog
# is a hard stop (exit 3), the same as a missing tool: carrying on would either fetch for nobody or
# guess the list, and neither is a measurement.
# shellcheck source=scripts/e2e/lib/offered-clouds.sh
. "$(dirname "${BASH_SOURCE[0]}")/e2e/lib/offered-clouds.sh"
if ! reaper_providers="$(offered_clouds packages/core/catalog/catalog.json)"; then
	echo "programme-fetch: the reaper's clouds could not be read from the catalog (REFUSED above) — run from the repo root" >&2
	exit 3
fi

# `derived_at` is the ONLY timestamp in the whole mechanism, and it lives here rather than in
# PROGRAMME.md's rendered text on purpose: a timestamp inside a diff-gated region would make every
# PR stale the moment it was opened. The rollup reads it to report staleness.
derived_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# ── A COUNT CANNOT DISTINGUISH "EXACTLY N" FROM "CAPPED AT N". ──
#
# This is the defect #3652 names, and the comment that used to sit here was the whole of it: "if it
# is ever hit the count below makes the truncation visible". It does not. `--limit 500` returned
# exactly 500 closed issues for weeks and the trailing printf said `500 closed issues` — byte
# identical to a repo that happens to have 500. 228 closed issues were being dropped every night.
#
# The consequence is not cosmetic. `issueState()` answers `unknown` for an issue that is in neither
# list, and `staleCitations` fires only on `closed` — so a red cell citing a DROPPED issue stays
# `failing` forever, which is the #1714/#1722/#2058 defect reintroduced by truncation rather than by
# logic.
#
# So the limit is raised well clear of the corpus (728 closed at the time of writing) AND the cap is
# CHECKED: a returned count at the limit is reported as capped, recorded in the snapshot as a fact
# the rollup can render, and annotated `::error::` in the run.
#
# WHY THIS DOES NOT `exit 1`. programme.yml runs this under `set -e` and opens its PR in a LATER
# step, so a non-zero exit here means no snapshot lands at all — and PROGRAMME.md's live half then
# FAILS `pnpm check:programme` for everybody a week later, which that workflow's own header calls
# the dangerous failure. Loud beats fatal: the snapshot still refreshes, carrying the flag that says
# what it is missing.
OPEN_LIMIT="${PROGRAMME_OPEN_LIMIT:-1000}"
CLOSED_LIMIT="${PROGRAMME_CLOSED_LIMIT:-3000}"

# Open issues.
issues="$(gh issue list --repo "$REPO" --state open --limit "$OPEN_LIMIT" \
	--json number,title,labels,createdAt,updatedAt \
	--jq '[.[] | {number, title, labels: [.labels[].name], createdAt, updatedAt}]')"

# Issues the tree CITES must be resolvable even when closed — that is the whole point of the
# stale-citation check — so closed issues are captured too, most-recently-updated first.
#
# `createdAt` and `closedAt` are captured because a red is EVIDENCE whether or not its issue is
# still open. A nightly RED filed at 09:46Z and closed at 11:25Z, with the snapshot derived at
# 11:32Z, entered neither `open_issues` (it was already closed) nor the stale-citation check (no
# cell cites it), so PROGRAMME.md published `0 failing` on a day that leg failed. Without these two
# fields the rollup cannot tell that red apart from one closed six months ago.
closed="$(gh issue list --repo "$REPO" --state closed --limit "$CLOSED_LIMIT" \
	--json number,title,labels,createdAt,closedAt \
	--jq '[.[] | {number, title, labels: [.labels[].name], createdAt, closedAt}]')"

open_count="$(printf '%s' "$issues" | jq 'length')"
closed_count="$(printf '%s' "$closed" | jq 'length')"
open_truncated=false
closed_truncated=false
if [ "$open_count" -ge "$OPEN_LIMIT" ]; then
	open_truncated=true
	echo "::error::programme-fetch: the OPEN issue query came back at its limit ($OPEN_LIMIT), so it is TRUNCATED and the tail was dropped. Raise PROGRAMME_OPEN_LIMIT / the default in scripts/programme-fetch.sh; until then every dropped issue reads as \`unknown\`." >&2
fi
if [ "$closed_count" -ge "$CLOSED_LIMIT" ]; then
	closed_truncated=true
	echo "::error::programme-fetch: the CLOSED issue query came back at its limit ($CLOSED_LIMIT), so it is TRUNCATED and the tail was dropped. Raise PROGRAMME_CLOSED_LIMIT / the default in scripts/programme-fetch.sh; until then a red cell citing a dropped issue can never be reclassified \`stale\`." >&2
fi

# Gate reality: NAMES ONLY (see the header).
#
# ⚠️ DO NOT restore a `2>/dev/null || echo '[]'` fallback here. That is what this used to do, and
# it turned "the token cannot read repo variables" into "this repo has no variables" — silently.
# programme.yml grants the default GITHUB_TOKEN only contents+pull-requests, which cannot list
# variables or secrets at all, so every refresh committed `variables: [], secrets: []` next to 42
# correctly-fetched issues, and PROGRAMME.md rendered EVERY gate `⛔ unwired` — including ones a
# green run had already proven wired. An empty list and a failed read must not look the same.
#
# The rollup now treats an empty inventory as `unknown` rather than `unwired`, so a failure here is
# no longer load-bearing for correctness — but it should still be LOUD rather than mistaken for a
# measurement.
#
# ── AND DO NOT DISCARD AN INVENTORY WE ALREADY HAVE. ──
#
# Writing `[]` on a failed read does not invent "unwired" — the rollup reads empty as `unknown` —
# but it does THROW AWAY a reading that was already made, which manufactures unknown out of
# knowledge. §4's rule is "`unknown` never collapses"; erasing an observed inventory collapses the
# other way, and it is not hypothetical: this workflow runs NIGHTLY and its token can never read
# these, so every night it reverted a hand-refreshed inventory and PROGRAMME.md went back to
# reporting ten gates as unknown while all ten were wired.
#
# So a failed read CARRIES FORWARD what the previous snapshot held, and records WHEN that was
# actually observed. A variable name does not rot quickly, and `inventory_observed_at` is what
# bounds how long a carried reading may stand.
#
# ⚠️ THAT BOUND WAS A CLAIM, NOT A RULE, UNTIL #3652. This comment used to point at "the snapshot's
# own 7-day staleness rule", meaning `programme-rollup.mjs`'s check on `derived_at` — which the same
# run re-stamps every night, so it could never age out a carried inventory. `inventory_observed_at`
# was written here and read by NOTHING: `derived_at` reached 2026-09-01 while this field sat at
# 2026-08-27, and deleting a gate variable would have left its row rendering `✅ wired` forever. The
# rollup now measures this field against `derived_at` — two persisted timestamps, so the rendered
# output stays a pure function of the snapshot — and degrades every declared gate to `unknown` once
# the gap exceeds a week.
prev_vars='[]'
prev_secrets='[]'
prev_observed=''
prev_reaper='[]'
prev_backup_status='null'
prev_smoke='null'
prev_nightly='null'
prev_nightly_observed=''
# THE START OF THE DERIVATION WINDOW, recorded rather than guessed.
#
# The rollup needs to know which issues closed since the LAST snapshot, because a red that is filed
# and closed between two refreshes is seen by neither one's `open_issues`. The previous snapshot's
# own `derived_at` is the exact boundary, and it is already on disk here — so it is carried into the
# new snapshot rather than reconstructed downstream from a cadence constant.
#
# It is the last COMMITTED refresh, not the last RUN one: programme.yml checks out `dev` and opens a
# PR, so if that PR sits unmerged for three days this reads three days old. That widens the window,
# which over-reports a red rather than missing one — the safe direction, and the reason this is
# preferred to `derived_at - 24h`.
prev_derived=''
if [ -f "$OUT" ]; then
	prev_vars="$(jq -c '.variables // []' "$OUT" 2>/dev/null || echo '[]')"
	prev_secrets="$(jq -c '.secrets // []' "$OUT" 2>/dev/null || echo '[]')"
	prev_observed="$(jq -r '.inventory_observed_at // ""' "$OUT" 2>/dev/null || echo '')"
	prev_reaper="$(jq -c '.orphan_reaper_observations // []' "$OUT" 2>/dev/null || echo '[]')"
	prev_derived="$(jq -r '.derived_at // ""' "$OUT" 2>/dev/null || echo '')"
	prev_backup_status="$(jq -c '.backup_status_observation // null' "$OUT" 2>/dev/null || echo 'null')"
	prev_smoke="$(jq -c '.post_deploy_smoke_observation // null' "$OUT" 2>/dev/null || echo 'null')"
	prev_nightly="$(jq -c '.nightly_observations // null' "$OUT" 2>/dev/null || echo 'null')"
	prev_nightly_observed="$(jq -r '.nightly_observed_at // ""' "$OUT" 2>/dev/null || echo '')"
fi

inventory_observed_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
carried=0
if ! vars="$(gh variable list --repo "$REPO" --json name --jq '[.[].name]')"; then
	echo "::warning::programme-fetch: could not list repo VARIABLES (the token likely lacks the scope). CARRYING FORWARD the previous inventory rather than erasing it." >&2
	vars="$prev_vars"
	carried=1
fi
if ! secrets="$(gh secret list --repo "$REPO" --json name --jq '[.[].name]')"; then
	echo "::warning::programme-fetch: could not list repo SECRETS (the token likely lacks the scope). CARRYING FORWARD the previous inventory rather than erasing it." >&2
	secrets="$prev_secrets"
	carried=1
fi
if [ "$carried" = "1" ]; then
	# Keep the ORIGINAL observation time: the point of the field is to say how old the reading is,
	# and stamping it now would make a carried inventory look freshly measured.
	inventory_observed_at="$prev_observed"
fi

# ── GATE REALITY, OBSERVED. ──
#
# The variable inventory above answers "is this gate DECLARED?". That is not the question the board
# is actually asking, and the difference has bitten: `E2E_GCP_WIF_PROVIDER` was set the whole time
# while every workflow_dispatch died at *Configure GCP credentials*, because a bare apply on
# infra/gcp-e2e narrowed the WIF trust to ref-only. A listing would have printed a confident ✅ for
# a cloud that had not federated in weeks.
#
# So ALSO record what the nightly OBSERVED. The workflow's `Record gate-off proof` step runs only
# when the gate is off, so its conclusion is a direct reading:
#
#   skipped  → the gate was ON and the leg proceeded   (reached)
#   success  → the gate was OFF and a gate-off proof was recorded  (not reached)
#
# This needs only `actions: read`, which a GITHUB_TOKEN *can* be granted — unlike variables and
# secrets, for which no workflow permission scope exists at all. The system is, in effect, telling us
# which question it is willing to answer honestly.
#
# Most recent observation per provider wins; runs are walked newest-first. A provider no recent run
# covers simply has no observation, and the rollup falls back to the declared inventory rather than
# inventing one.
gate_runs=20
if ! runs="$(gh api "repos/$REPO/actions/workflows/e2e-nightly.yml/runs?per_page=$gate_runs" --jq '[.workflow_runs[] | {id, created_at}]')"; then
	echo "::warning::programme-fetch: could not list e2e-nightly runs; gate reality falls back to the declared inventory." >&2
	runs='[]'
fi

observations='[]'
seen_providers=""
for run_id in $(printf '%s' "$runs" | jq -r '.[].id'); do
	jobs="$(gh api "repos/$REPO/actions/runs/$run_id/jobs?per_page=100" 2>/dev/null || echo '{"jobs":[]}')"
	# The provider is the parenthesised matrix value in the job name; the gate reading is the
	# `Record gate-off proof` step's conclusion. A job missing that step tells us nothing and is
	# skipped rather than guessed at.
	# RAW FACTS ONLY. Whether those facts amount to "the gate was reached" is a JUDGEMENT, and this
	# file deliberately holds none — see the header. The rollup decides, and its self-test can drive
	# every combination offline, which a shell pipeline against a live API never could.
	#
	# `earlier_failure` is the fact that makes the judgement possible. `Record gate-off proof` carries
	# a bare `if:`, which implies success(), so `skipped` means EITHER "the gate was on and the leg
	# proceeded" OR "an earlier step failed and we never got here". Those are opposite readings, and
	# the second would print a confident ✅ for a leg that never started — the exact false-green this
	# whole change exists to avoid, pointing the other way. The step numbers are already in the
	# payload, so distinguishing them costs no extra call.
	obs="$(printf '%s' "$jobs" | jq -c --arg run "$run_id" '
    [ .jobs[]
      | select(.name | test("^Provision .*\\(([a-z]+)\\)$"))
      | { provider: (.name | capture("\\((?<p>[a-z]+)\\)$").p),
          steps: (.steps // []),
          run: $run,
          at: .started_at }
      | . as $j
      | ($j.steps | map(select(.name == "Record gate-off proof")) | first) as $gate
      | select($gate != null)
      | { provider: $j.provider,
          gate_off: $gate.conclusion,
          earlier_failure: ([ $j.steps[] | select(.number < $gate.number) | select(.conclusion == "failure") ] | length > 0),
          run: $j.run,
          at: $j.at } ]' 2>/dev/null || echo '[]')"
	for provider in $(printf '%s' "$obs" | jq -r '.[].provider'); do
		case " $seen_providers " in *" $provider "*) continue ;; esac
		seen_providers="$seen_providers $provider"
		one="$(printf '%s' "$obs" | jq -c --arg p "$provider" '[.[] | select(.provider == $p)][0]')"
		observations="$(printf '%s' "$observations" | jq -c --argjson o "$one" '. + [$o]')"
	done
done

# ── ORPHAN REAPER REALITY, OBSERVED. ──
#
# The reaper's step summary expires and cannot satisfy PROGRAMME.md's "nothing is standing"
# predicate. Each matrix leg now uploads one versioned, secret-free JSON result. Walk completed
# runs newest-first and retain the newest REAL RECLAIM per provider: a one-cloud dispatch must not
# erase the other four, while a diagnostic dry-run must not replace authoritative clean evidence.
#
# ARTIFACTS ARE UNTRUSTED INPUT. Accept one exact filename, no directories or extra entries, then
# pass it through the strict schema validator before jq ever sees it. The raw sweep log is never an
# artifact and no resource name reaches this snapshot.
reaper_observations="$prev_reaper"
reaper_tmp="$(mktemp -d)"
trap 'rm -rf "$reaper_tmp"' EXIT
if reaper_runs="$(gh api "repos/$REPO/actions/workflows/e2e-orphan-reaper.yml/runs?status=completed&per_page=100" \
	--jq '[.workflow_runs[] | {id, completed_at: .updated_at}]')"; then
	fresh_reaper='[]'
	seen_reaper=''
	# STOP WALKING ONCE EVERY CLOUD IS RESOLVED. `seen_reaper` skips a resolved PROVIDER but not the
	# RUN, so the loop kept issuing one `gh api …/artifacts` call for every one of up to 100
	# completed runs. The newest run normally carries every leg, which made ~99 of those calls
	# guaranteed to find nothing — pure latency on a nightly refresh and pure rate-limit exposure
	# against the same token that still has issues, variables and secrets to read.
	#
	# The counter is a plain shell variable and stays correct BECAUSE the loop is fed by a process
	# substitution rather than a pipe: `while … done < <(…)` runs in THIS shell, which is also why
	# `seen_reaper` and `fresh_reaper` survive each iteration.
	#
	# The target is derived from the provider list rather than written as a number, so a cloud the
	# catalog adds cannot leave the walk stopping one cloud early — which would look exactly like
	# that cloud never having run. `reaper_providers` is the catalog's scored set, read at the top.
	# shellcheck disable=SC2086  # deliberate word splitting over the catalog's slugs.
	reaper_provider_count="$(printf '%s\n' $reaper_providers | grep -c .)"
	reaper_resolved=0
	while IFS=$'\t' read -r reaper_run_id reaper_completed_at; do
		if [ "$reaper_resolved" -ge "$reaper_provider_count" ]; then break; fi
		[ -n "$reaper_run_id" ] || continue
		if ! artifacts="$(gh api "repos/$REPO/actions/runs/$reaper_run_id/artifacts?per_page=100" 2>/dev/null)"; then
			echo "::warning::programme-fetch: could not list artifacts for reaper run $reaper_run_id; retaining earlier evidence." >&2
			continue
		fi
		# shellcheck disable=SC2086  # deliberate word splitting over the catalog's provider list.
		for provider in $reaper_providers; do
			case " $seen_reaper " in *" $provider "*) continue ;; esac
			artifact_id="$(printf '%s' "$artifacts" | jq -r --arg n "orphan-reaper-result-${provider}-${reaper_run_id}" '.artifacts[]? | select(.name == $n and .expired == false) | .id' | head -1)"
			[ -n "$artifact_id" ] || continue
			zip="$reaper_tmp/${reaper_run_id}-${provider}.zip"
			raw="$reaper_tmp/${reaper_run_id}-${provider}.json"
			if ! gh api "repos/$REPO/actions/artifacts/$artifact_id/zip" >"$zip"; then
				echo "::warning::programme-fetch: could not download reaper artifact $artifact_id; retaining earlier evidence." >&2
				continue
			fi
			entries="$(unzip -Z1 "$zip" 2>/dev/null || true)"
			if [ "$entries" != "orphan-reaper-result.json" ]; then
				echo "::warning::programme-fetch: reaper artifact $artifact_id did not contain exactly orphan-reaper-result.json; refusing it." >&2
				continue
			fi
			if ! unzip -p "$zip" orphan-reaper-result.json >"$raw"; then
				echo "::warning::programme-fetch: could not read reaper artifact $artifact_id; refusing it." >&2
				continue
			fi
			# KEEP THE VALIDATOR'S STDERR. It is the only thing that names the offending field, and
			# `2>/dev/null` threw it away — leaving a warning that says an artifact was refused and
			# nothing at all about why, on the one path where the answer is already computed and
			# free. The validator's message is derived from the artifact's SHAPE (field names and
			# type complaints), never its values, so it is safe to echo.
			validation_error="$reaper_tmp/${reaper_run_id}-${provider}.err"
			if ! normalized="$(node scripts/e2e/reaper-result.mjs validate --file "$raw" 2>"$validation_error")"; then
				echo "::warning::programme-fetch: reaper artifact $artifact_id failed schema validation; refusing it. $(tr '\n' ' ' <"$validation_error")" >&2
				continue
			fi
			if ! printf '%s' "$normalized" | jq -e --arg p "$provider" --arg r "$reaper_run_id" '.provider == $p and .run_id == $r' >/dev/null; then
				echo "::warning::programme-fetch: reaper artifact $artifact_id disagrees with its provider/run identity; refusing it." >&2
				continue
			fi
			# A dry-run is useful diagnostics, but it inspected without reclaiming and cannot replace
			# the newest authoritative reclaim result for this cloud.
			if [ "$(printf '%s' "$normalized" | jq -r .mode)" != "reclaim" ]; then continue; fi
			# `completed_at` IS THE ONE FIELD THE VALIDATOR NEVER SAW. Everything above is checked by
			# `reaper-result.mjs validate`, and then this line adds a field after that check has
			# already passed. A null or empty `.updated_at` from the runs API — a transport hiccup,
			# not a corrupted artifact — wrote `"completed_at": ""`, which the rollup then read as an
			# unparseable timestamp. Refusing it here keeps a bad field out of the snapshot, where it
			# would otherwise be carried forward unchanged every night.
			if [ -z "$reaper_completed_at" ] || [ "$reaper_completed_at" = "null" ]; then
				echo "::warning::programme-fetch: reaper artifact $artifact_id has no usable completion time (updated_at was empty); refusing it." >&2
				continue
			fi
			observation="$(printf '%s' "$normalized" | jq -c --arg at "$reaper_completed_at" '. + {completed_at: $at}')"
			# Re-validate WITH the injected field rather than trusting the addition. The composed
			# object is the only shape anything downstream reads, so it is the shape that has to be
			# checked. `validate` reads a path, so this goes through a temp file rather than a pipe.
			composed="$reaper_tmp/${reaper_run_id}-${provider}-composed.json"
			printf '%s' "$observation" >"$composed"
			if ! node scripts/e2e/reaper-result.mjs validate --file "$composed" --allow-completed-at >/dev/null 2>&1; then
				echo "::warning::programme-fetch: reaper artifact $artifact_id failed validation after completed_at was added; refusing it." >&2
				continue
			fi
			fresh_reaper="$(printf '%s' "$fresh_reaper" | jq -c --argjson o "$observation" '. + [$o]')"
			seen_reaper="$seen_reaper $provider"
			reaper_resolved=$((reaper_resolved + 1))
		done
	done < <(printf '%s' "$reaper_runs" | jq -r '.[] | [.id, .completed_at] | @tsv')

	# New observations overwrite the same provider only. Missing providers carry forward and age
	# naturally against this snapshot's persisted derived_at; after 48h the rollup marks them stale.
	reaper_observations="$(jq -cn --argjson previous "$prev_reaper" --argjson fresh "$fresh_reaper" '
    (reduce ($previous[]?) as $o ({}; if (($o | type) == "object" and ($o.provider | type) == "string") then .[$o.provider] = $o else . end)) as $by_provider
    | reduce ($fresh[]?) as $o ($by_provider; .[$o.provider] = $o)
    | [to_entries[] | .value]')"
else
	echo "::warning::programme-fetch: could not list orphan-reaper runs; CARRYING FORWARD prior observations rather than erasing them." >&2
fi

# ── B7's off-box backup reading (BKP-L2, #7244). ──
#
# backup-status.yml runs in the private alethialabs-io/ops repo since #7970, not here, so its runs are
# listed in BACKUP_STATUS_REPO with BACKUP_STATUS_GH_TOKEN (programme.yml mints that token from the CI
# App, scoped to ops). With no BACKUP_STATUS_GH_TOKEN the calls use gh's own auth (GH_TOKEN, or a
# local login); a token that cannot read ops makes the listing fail, and the previous observation is
# carried forward exactly as below.
#
# backup-status.yml publishes one `backup-status-result-<run id>` artifact per run holding exactly
# backup-status.json. The NEWEST readable one from a run on `main` becomes `backup_status_observation`;
# the rollup judges its age against this snapshot's instant. Only `main`'s runs are listed: the role
# that reads the store trusts main alone, so a result from any other branch measured nothing and is
# not evidence. A walk that finds nothing usable carries the previous observation forward (it ages
# out on its own in the rollup) rather than erasing it.
BACKUP_STATUS_REPO="${BACKUP_STATUS_REPO:-alethialabs-io/ops}"
# gh, authenticated for the backup-status repo. Only these calls see BACKUP_STATUS_GH_TOKEN.
bs_gh() {
	if [ -n "${BACKUP_STATUS_GH_TOKEN:-}" ]; then
		GH_TOKEN="$BACKUP_STATUS_GH_TOKEN" gh "$@"
	else
		gh "$@"
	fi
}
backup_status_observation="$prev_backup_status"
if backup_runs="$(bs_gh api "repos/$BACKUP_STATUS_REPO/actions/workflows/backup-status.yml/runs?branch=main&status=completed&per_page=20" \
	--jq '[.workflow_runs[] | {id, event, head_branch, updated_at}]' 2>/dev/null)"; then
	while IFS=$'\t' read -r bs_run_id bs_event bs_branch bs_completed_at; do
		[ -n "$bs_run_id" ] || continue
		[ "$bs_branch" = "main" ] || continue
		artifacts="$(bs_gh api "repos/$BACKUP_STATUS_REPO/actions/runs/$bs_run_id/artifacts?per_page=100" 2>/dev/null)" || continue
		artifact_id="$(printf '%s' "$artifacts" | jq -r --arg n "backup-status-result-${bs_run_id}" '.artifacts[]? | select(.name == $n and .expired == false) | .id' | head -1)"
		[ -n "$artifact_id" ] || continue
		zip="$reaper_tmp/backup-status-${bs_run_id}.zip"
		raw="$reaper_tmp/backup-status-${bs_run_id}.json"
		bs_gh api "repos/$BACKUP_STATUS_REPO/actions/artifacts/$artifact_id/zip" >"$zip" 2>/dev/null || continue
		if [ "$(unzip -Z1 "$zip" 2>/dev/null)" != "backup-status.json" ] || ! unzip -p "$zip" backup-status.json >"$raw"; then
			echo "::warning::programme-fetch: backup-status artifact $artifact_id did not contain exactly backup-status.json; refusing it." >&2
			continue
		fi
		if ! result="$(node scripts/backup-status-result.mjs validate --file "$raw" 2>"$raw.err")"; then
			echo "::warning::programme-fetch: backup-status artifact $artifact_id failed validation; refusing it. $(tr '\n' ' ' <"$raw.err")" >&2
			continue
		fi
		backup_status_observation="$(jq -cn --argjson result "$result" --arg run_id "$bs_run_id" --arg event "$bs_event" \
			--arg branch "$bs_branch" --arg at "$bs_completed_at" \
			'{run_id: $run_id, event_name: $event, head_branch: $branch, completed_at: $at, result: $result}')"
		break
	done < <(printf '%s' "$backup_runs" | jq -r '.[] | [.id, .event, .head_branch, .updated_at] | @tsv')
else
	echo "programme-fetch: could not list backup-status.yml runs in $BACKUP_STATUS_REPO (no token that can read it, or not on its default branch yet?); carrying the previous observation forward." >&2
fi

# ── B7's public-hosts reading (#7392). ──
#
# deploy-console.yml's `smoke` job uploads `post-deploy-smoke` (smoke-report.json plus failure
# screenshots) on every production deploy. The NEWEST deploy run on `main` whose smoke job RAN
# becomes `post_deploy_smoke_observation`, holding the summary scripts/post-deploy-smoke-result.mjs
# makes of the report (check ids and counts — never the report's failure or note text).
#
# "Whose smoke job ran" is decided from the run's jobs, not from whether an artifact exists. A run
# whose smoke was skipped (the deploy failed, or nothing deployed) did not change what production
# serves, so the walk moves on to an older run. But a run whose smoke DID run and left no readable
# report is the newest deploy's smoke, and walking past it to an older green report would hide it —
# so it is recorded with `result: null` and the reason, and the rollup reads it as not met.
#
# Only `main`'s runs are listed: the smoke job runs only on refs/heads/main. A listing that fails
# carries the previous observation forward; the rollup ages it out against derived_at.
post_deploy_smoke_observation="$prev_smoke"
if smoke_runs="$(gh api "repos/$REPO/actions/workflows/deploy-console.yml/runs?branch=main&status=completed&per_page=20" \
	--jq '[.workflow_runs[] | {id, event, head_branch, head_sha, updated_at}]' 2>/dev/null)"; then
	while IFS=$'\t' read -r sm_run_id sm_event sm_branch sm_sha sm_completed_at; do
		[ -n "$sm_run_id" ] || continue
		[ "$sm_branch" = "main" ] || continue
		# The job's name is "Post-deploy smoke (…)"; its latest attempt's conclusion is what counts.
		sm_conclusion="$(gh api "repos/$REPO/actions/runs/$sm_run_id/jobs?per_page=100" \
			--jq '[.jobs[] | select(.name | startswith("Post-deploy smoke")) | .conclusion // ""] | first // ""' 2>/dev/null)" || {
			echo "programme-fetch: could not read run $sm_run_id's jobs; carrying the previous smoke observation forward." >&2
			break
		}
		case "$sm_conclusion" in '' | skipped) continue ;; esac
		sm_result='null'
		sm_missing=''
		# An API call that fails here stops the walk and keeps the previous observation: moving on to an
		# older run would skip the newest deploy, and recording it unmet would red B7 over a blip.
		artifacts="$(gh api "repos/$REPO/actions/runs/$sm_run_id/artifacts?per_page=100" 2>/dev/null)" || {
			echo "programme-fetch: could not list run $sm_run_id's artifacts; carrying the previous smoke observation forward." >&2
			break
		}
		artifact_id="$(printf '%s' "$artifacts" | jq -r '.artifacts[]? | select(.name == "post-deploy-smoke" and .expired == false) | .id' | head -1)"
		zip="$reaper_tmp/post-deploy-smoke-${sm_run_id}.zip"
		raw="$reaper_tmp/post-deploy-smoke-${sm_run_id}.json"
		if [ -z "$artifact_id" ]; then
			sm_missing="the smoke job concluded ${sm_conclusion} and no unexpired post-deploy-smoke artifact exists"
		elif ! gh api "repos/$REPO/actions/artifacts/$artifact_id/zip" >"$zip" 2>/dev/null; then
			echo "programme-fetch: could not download post-deploy-smoke artifact $artifact_id; carrying the previous smoke observation forward." >&2
			break
		elif ! unzip -Z1 "$zip" 2>/dev/null | grep -qx 'smoke-report.json' || ! unzip -p "$zip" smoke-report.json >"$raw"; then
			sm_missing="the post-deploy-smoke artifact holds no smoke-report.json"
		elif ! sm_result="$(node scripts/post-deploy-smoke-result.mjs summarize --file "$raw" 2>"$raw.err")"; then
			echo "::warning::programme-fetch: post-deploy-smoke artifact $artifact_id failed validation. $(tr '\n' ' ' <"$raw.err")" >&2
			sm_result='null'
			sm_missing="the smoke report failed validation: $(head -c 300 "$raw.err" | tr '\n' ' ')"
		fi
		post_deploy_smoke_observation="$(jq -cn --argjson result "$sm_result" --arg run_id "$sm_run_id" --arg event "$sm_event" \
			--arg branch "$sm_branch" --arg sha "$sm_sha" --arg at "$sm_completed_at" --arg conclusion "$sm_conclusion" \
			--arg missing "$sm_missing" \
			'{run_id: $run_id, event_name: $event, head_branch: $branch, head_sha: $sha, completed_at: $at,
			  smoke_conclusion: $conclusion, report_missing: (if $missing == "" then null else $missing end), result: $result}')"
		break
	done < <(printf '%s' "$smoke_runs" | jq -r '.[] | [.id, .event, .head_branch, .head_sha, .updated_at] | @tsv')
else
	echo "programme-fetch: could not list deploy-console.yml runs; carrying the previous smoke observation forward." >&2
fi

# ── B2's "buildSha is on `main`" reading. ──
#
# docs/beta/README.md §B2 requires the build a B2 record names to be on `main`. That is a question
# about git history, which the rollup never asks (history depth differs between CI and a laptop, so
# the render would differ). It is asked HERE, of the GitHub compare API, and written into the
# snapshot as `b2_builds_on_main: {"<full sha>": true|false}` for every `buildSha` in a B2 record's
# front matter (the B2 rows of the rollup's EVIDENCE_DIRS).
#
# `compare/<sha>...main` reads `main` as the head: `ahead` (main is ahead of the sha) or `identical`
# means the sha is an ancestor of main → true; `behind` or `diverged` → false. Any other answer, or a
# failed call (a 404 for an unknown sha included — that is also what a token without access sees),
# records NOTHING for that sha, so the rollup keeps it unmeasured and never meets it by silence.
#
# A previous `true` is carried when the lookup fails: `main` is never rewritten, so a commit that was
# once an ancestor of it stays one. A previous `false` is never carried — the sha may have landed since.
prev_b2_on_main="$(jq -c '.b2_builds_on_main // {}' "$OUT" 2>/dev/null || echo '{}')"
b2_builds_on_main='{}'
b2_shas="$(for d in apps/console/docs/qa/prod-runs docs/beta/evidence/managed-runner; do
	[ -d "$d" ] || continue
	for f in "$d"/*.md; do
		[ -f "$f" ] || continue
		[ "$(basename "$f")" != README.md ] || continue # the rollup reads no README as a record
		# Front matter only: the lines between the first two `---` lines.
		awk '/^---[[:space:]]*$/ { n++; next } n == 1' "$f" |
			awk '/^predicate:[[:space:]]*"?B2"?[[:space:]]*$/ { b2 = 1 }
				/^buildSha:/ { s = $2; gsub(/"/, "", s) }
				END { if (b2 && s ~ /^[0-9a-f]{40}$/) print s }'
	done
done | sort -u)"
for b2_sha in $b2_shas; do
	b2_status="$(gh api "repos/$REPO/compare/$b2_sha...main" --jq '.status' 2>/dev/null)" || b2_status=''
	case "$b2_status" in
	ahead | identical) b2_on=true ;;
	behind | diverged) b2_on=false ;;
	*)
		if [ "$(printf '%s' "$prev_b2_on_main" | jq -r --arg s "$b2_sha" '.[$s] // empty')" = "true" ]; then
			b2_on=true
		else
			echo "programme-fetch: could not compare $b2_sha with main; B2 leaves it unmeasured." >&2
			continue
		fi
		;;
	esac
	b2_builds_on_main="$(printf '%s' "$b2_builds_on_main" | jq -c --arg s "$b2_sha" --argjson v "$b2_on" '.[$s] = $v')"
done

# ── B9's nightly reading (#9249). ──
#
# B9 counts the last 7 SCHEDULED e2e-nightly.yml runs and needs each one's per-cloud leg status. That
# status is what scripts/e2e/nightly-rollup.sh derives inside the run, from the run's proof artifacts
# and its jobs payload — so it is derived again HERE, by the same script, from the same inputs. Using
# the run's own artifacts rather than a new artifact means the runs from before this change are read
# too, as long as their proof artifacts have not expired (30 days).
#
# RAW FACTS ONLY, as everywhere in this file: each entry is {run_id, run_attempt, event_name,
# head_branch, created_at, conclusion, verdicts, unreadable}, where `verdicts` is {cloud: status} for
# every leg the run carried, or null with `unreadable` saying why. Whether 7 runs make B9 green is the
# rollup's judgement (deriveNightlyWindow), not this file's.
#
# Cheap by construction: a run already in the previous snapshot with readable verdicts for the same
# attempt is carried, not fetched again, so a normal day costs one listing plus one new run. A listing
# that fails carries the whole previous reading forward, with its ORIGINAL `nightly_observed_at`, and
# the rollup stops trusting it after 48 hours.
NIGHTLY_KEEP=10
nightly_observations="$prev_nightly"
nightly_observed_at="$prev_nightly_observed"
# A run is never one we cannot classify in a hurry: an expired or missing artifact is `unreadable`,
# never a FAIL, because nightly-rollup.sh reads a leg whose job exists but whose bundle is gone as a
# red — true inside the run, false a month later.
nightly_unreadable() { # <run_id> <attempt> <created_at> <conclusion> <branch> <reason>
	jq -cn --arg id "$1" --arg attempt "$2" --arg at "$3" --arg conclusion "$4" --arg branch "$5" --arg why "$6" \
		'{run_id: $id, run_attempt: $attempt, event_name: "schedule", head_branch: $branch, created_at: $at, conclusion: $conclusion, verdicts: null, unreadable: $why}'
}
if nightly_runs="$(gh api "repos/$REPO/actions/workflows/e2e-nightly.yml/runs?event=schedule&status=completed&per_page=$NIGHTLY_KEEP" \
	--jq '[.workflow_runs[] | {id, run_attempt, created_at, conclusion, head_branch}]' 2>/dev/null)"; then
	fresh_nightly='[]'
	while IFS=$'\t' read -r n_id n_attempt n_created n_conclusion n_branch; do
		[ -n "$n_id" ] || continue
		n_entry="$(printf '%s' "$prev_nightly" | jq -c --arg id "$n_id" --arg attempt "$n_attempt" \
			'[(. // [])[] | select(.run_id == $id and .run_attempt == $attempt and .verdicts != null)][0] // empty' 2>/dev/null)"
		if [ -z "$n_entry" ]; then
			n_dir="$reaper_tmp/nightly-$n_id"
			mkdir -p "$n_dir/proofs" "$n_dir/out"
			if ! gh api "repos/$REPO/actions/runs/$n_id/jobs?per_page=100" --paginate --slurp >"$n_dir/jobs.json" 2>/dev/null; then
				n_entry="$(nightly_unreadable "$n_id" "$n_attempt" "$n_created" "$n_conclusion" "$n_branch" "its jobs could not be read")"
			elif ! n_artifacts="$(gh api "repos/$REPO/actions/runs/$n_id/artifacts?per_page=100" 2>/dev/null)"; then
				n_entry="$(nightly_unreadable "$n_id" "$n_attempt" "$n_created" "$n_conclusion" "$n_branch" "its artifacts could not be listed")"
			else
				n_proofs="$(printf '%s' "$n_artifacts" | jq -c --arg id "$n_id" '[.artifacts[]? | select(.name | test("^e2e-proof-[a-z0-9]+-" + $id + "$"))]')"
				n_why=''
				if [ "$(printf '%s' "$n_proofs" | jq 'length')" = "0" ]; then
					n_why="it has no proof artifacts"
				elif [ "$(printf '%s' "$n_proofs" | jq '[.[] | select(.expired)] | length')" != "0" ]; then
					n_why="its proof artifacts have expired"
				else
					while IFS=$'\t' read -r n_art_id n_art_name; do
						[ -n "$n_art_id" ] || continue
						if ! gh api "repos/$REPO/actions/artifacts/$n_art_id/zip" >"$n_dir/$n_art_name.zip" 2>/dev/null ||
							! unzip -q -o "$n_dir/$n_art_name.zip" -d "$n_dir/proofs/$n_art_name" >/dev/null 2>&1; then
							n_why="proof artifact $n_art_name could not be downloaded"
							break
						fi
					done < <(printf '%s' "$n_proofs" | jq -r '.[] | [.id, .name] | @tsv')
				fi
				if [ -z "$n_why" ]; then
					# The provision matrix's aggregate, as `needs.provision.result` would have read it.
					n_matrix="$(jq -r '[.[].jobs[]? | select(.name | startswith("Provision")) | .conclusion] |
						if any(. == "failure") then "failure" elif any(. == "cancelled") then "cancelled" else "success" end' "$n_dir/jobs.json" 2>/dev/null || echo unknown)"
					if RUN_ID="$n_id" RUN_ATTEMPT="$n_attempt" PROOFS_DIR="$n_dir/proofs" JOBS_JSON="$n_dir/jobs.json" \
						OUT_DIR="$n_dir/out" MATRIX_RESULT="$n_matrix" E2E_DIMENSION=floor \
						RUN_URL="https://github.com/$REPO/actions/runs/$n_id" \
						bash scripts/e2e/nightly-rollup.sh >/dev/null 2>&1 && [ -s "$n_dir/out/verdicts.json" ] &&
						n_verdicts="$(jq -c --arg id "$n_id" 'select(.run_id == $id) | [.legs[] | {key: .cloud, value: .status}] | from_entries' "$n_dir/out/verdicts.json" 2>/dev/null)" &&
						[ -n "$n_verdicts" ]; then
						n_entry="$(jq -cn --arg id "$n_id" --arg attempt "$n_attempt" --arg at "$n_created" --arg conclusion "$n_conclusion" \
							--arg branch "$n_branch" --argjson v "$n_verdicts" \
							'{run_id: $id, run_attempt: $attempt, event_name: "schedule", head_branch: $branch, created_at: $at, conclusion: $conclusion, verdicts: $v, unreadable: null}')"
					else
						n_why="scripts/e2e/nightly-rollup.sh could not derive its verdicts"
					fi
				fi
				[ -n "$n_entry" ] || n_entry="$(nightly_unreadable "$n_id" "$n_attempt" "$n_created" "$n_conclusion" "$n_branch" "$n_why")"
			fi
		fi
		fresh_nightly="$(printf '%s' "$fresh_nightly" | jq -c --argjson e "$n_entry" '. + [$e]')"
	done < <(printf '%s' "$nightly_runs" | jq -r '.[] | [(.id | tostring), (.run_attempt | tostring), .created_at, (.conclusion // ""), (.head_branch // "")] | @tsv')
	nightly_observations="$fresh_nightly"
	nightly_observed_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
else
	echo "programme-fetch: could not list the scheduled e2e-nightly.yml runs; carrying the previous nightly reading forward." >&2
fi

# ── THE COMPOSITION READS ITS BIG INPUTS FROM FILES, NOT FROM argv. ──
#
# This was `--argjson open_issues "$issues" --argjson closed_issues "$closed" …`, and it died:
#
#     scripts/programme-fetch.sh: line 368: /usr/bin/jq: Argument list too long
#
# Linux caps a SINGLE argv entry at MAX_ARG_STRLEN — 131072 bytes — independently of the much
# larger ARG_MAX for the whole vector, so headroom in the total does not save one oversized
# argument. Measured on 2026-09-08: `$closed` is 194183 bytes over 804 issues, so that one argument
# is half again the cap on its own. The list only grows, so it does not come back under.
#
# It reproduces on a Mac only at a different threshold, which is worth knowing before anyone
# "cannot repro": macOS has no per-argument cap, so the same command survives the real payload here
# and fails at the 1 MiB total instead. Same exit code (126), different limit — do not read a local
# pass as evidence.
#
# The failure mode is what makes this worth a comment rather than a one-line change. The refresher
# ran nightly and failed nightly for a week, with no signal anywhere near it; what people SAW was
# `Authz / open-core guards` going red on every unrelated PR in the repository, blaming a stale
# snapshot. `programme.yml`'s own header predicted exactly that ("a silently dead refresher … reds
# `pnpm check:programme` for everyone about a week later"), and it was right.
#
# `--slurpfile` reads a file as a STREAM of JSON values into an array, so a file holding one
# document arrives as `$name[0]`. That indirection is the reason `arg_file` exists rather than a
# bare `printf`: --slurpfile over an EMPTY file yields `[]`, whose `[0]` is `null`, which would
# write `open_issues: null` into the snapshot and reach the rollup as a shape it does not accept.
# An unset variable takes its stated default instead, so an empty file is not reachable.
arg_dir="$(mktemp -d)"
trap 'rm -rf "$reaper_tmp" "$arg_dir"' EXIT

# arg_file writes one jq input and echoes its path. $2 is the value; $3 is what to write when the
# value is empty, which is a defaulting decision and so is spelled at each call site.
arg_file() {
	local name="$1" value="$2" fallback="$3"
	if [ -z "$value" ]; then value="$fallback"; fi
	printf '%s' "$value" >"$arg_dir/$name.json"
	printf '%s' "$arg_dir/$name.json"
}

jq -n \
	--arg derived_at "$derived_at" \
	--arg previous_derived_at "$prev_derived" \
	--arg repo "$REPO" \
	--slurpfile open_issues "$(arg_file open_issues "$issues" '[]')" \
	--slurpfile closed_issues "$(arg_file closed_issues "$closed" '[]')" \
	--argjson open_issues_truncated "$open_truncated" \
	--argjson closed_issues_truncated "$closed_truncated" \
	--slurpfile variables "$(arg_file variables "$vars" '[]')" \
	--slurpfile secrets "$(arg_file secrets "$secrets" '[]')" \
	--slurpfile gate_observations "$(arg_file gate_observations "$observations" '[]')" \
	--slurpfile orphan_reaper_observations "$(arg_file orphan_reaper "$reaper_observations" '[]')" \
	--arg inventory_observed_at "$inventory_observed_at" \
	--argjson backup_status_observation "$backup_status_observation" \
	--argjson post_deploy_smoke_observation "$post_deploy_smoke_observation" \
	--argjson b2_builds_on_main "$b2_builds_on_main" \
	--slurpfile nightly_observations "$(arg_file nightly_observations "$nightly_observations" 'null')" \
	--arg nightly_observed_at "$nightly_observed_at" \
	'{
    "_doc": "GENERATED by scripts/programme-fetch.sh. Do not edit. The LIVE board and orphan-reaper state PROGRAMME.md cannot derive from the tree. Variable and secret NAMES only — never values.",
    derived_at: $derived_at,
    previous_derived_at: $previous_derived_at,
    repo: $repo,
    open_issues: $open_issues[0],
    closed_issues: $closed_issues[0],
    open_issues_truncated: $open_issues_truncated,
    closed_issues_truncated: $closed_issues_truncated,
    variables: $variables[0],
    secrets: $secrets[0],
    inventory_observed_at: $inventory_observed_at,
    gate_observations: $gate_observations[0],
    orphan_reaper_observations: $orphan_reaper_observations[0],
    backup_status_observation: $backup_status_observation,
    post_deploy_smoke_observation: $post_deploy_smoke_observation,
    b2_builds_on_main: $b2_builds_on_main,
    nightly_observations: $nightly_observations[0],
    nightly_observed_at: (if $nightly_observed_at == "" then null else $nightly_observed_at end)
  }' >"$OUT"

# The counts say CAPPED or not. A bare number is the thing that read identically at "500 total" and
# "500 dropped 228", which is how this went unnoticed for weeks.
open_note=''
closed_note=''
if [ "$open_truncated" = true ]; then open_note=" (CAPPED at $OPEN_LIMIT — TRUNCATED)"; fi
if [ "$closed_truncated" = true ]; then closed_note=" (CAPPED at $CLOSED_LIMIT — TRUNCATED)"; fi
printf 'programme-fetch: wrote %s — %s open%s / %s closed%s issues, %s variables, %s secrets, %s gate observations, %s reaper observations\n' \
	"$OUT" \
	"$(jq '.open_issues | length' "$OUT")" \
	"$open_note" \
	"$(jq '.closed_issues | length' "$OUT")" \
	"$closed_note" \
	"$(jq '.variables | length' "$OUT")" \
	"$(jq '.secrets | length' "$OUT")" \
	"$(jq '.gate_observations | length' "$OUT")" \
	"$(jq '.orphan_reaper_observations | length' "$OUT")"
