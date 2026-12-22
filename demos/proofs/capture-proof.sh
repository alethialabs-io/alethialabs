#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# capture-proof.sh — Proof capture v2 for the T2 real-cloud nightly (BYOC A0.4).
#
# Where the legacy capture-e1.sh only ran on SUCCESS and dumped raw kubectl output, this
# builds a structured, SCRUBBED proof bundle on EVERY attempt (pass OR fail) so a red night
# is debuggable, derives a per-provider PASS/FAIL verdict, and — critically — routes
# everything captured through the A0.0 secret scrub (demos/proofs/scrub.sh) and asserts the
# finished bundle is grep-clean before exiting. If a secret ever survives, the step goes RED
# rather than committing/uploading it (program invariant 2).
#
# It is driven by the workflow (env below) but is runnable by hand too. It NEVER provisions,
# reads creds only to redact their VALUES, and touches nothing outside its output dir.
#
# Inputs (env; CLI args are a convenience fallback for provider/run-tag):
#   PROVIDER                        arg1 — hetzner|aws|…            (required)
#   ALETHIA_E2E_PROOF_RUN_TAG       arg2 — e.g. nightly-<run_id>    (default: local-<stamp>)
#   ALETHIA_E2E_PROOF_OUTCOME       success|failure|cancelled|…     (the T2 step's outcome)
#   ALETHIA_E2E_T2_RUNNER_LOG       path to the runner process log  (the summary source)
#   ALETHIA_E2E_T2_TEST_LOG         path to the go-test stream      (the assertions source)
#   KUBECONFIG                      host kubeconfig for cluster state (optional; success path)
#   ALETHIA_E2E_REGION / _CLUSTER   region + unique cluster name    (for the summary)
#   ALETHIA_E2E_PROOF_START_EPOCH   epoch seconds at T2 start        (for the wall-clock)
#   ALETHIA_DATABASE_URL            migrated control-plane DB        (best-effort receipt pull)
#   HCLOUD_TOKEN / E2E_GIT_TOKEN    the run's secrets                (redacted, never captured)
#   GITHUB_STEP_SUMMARY             the verdict destination          (optional; stdout otherwise)
#
# Output: demos/proofs/<provider>/<UTC-stamp>/  with provision-summary.json, VERDICT.txt,
#   summary.txt (scrubbed runner-log highlights), receipt.json + verify-result.json (if the
#   DB is reachable), and — on the success path — scrubbed cluster state (nodes/pods/argocd).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=demos/proofs/scrub.sh
source "$root/demos/proofs/scrub.sh"

# ── --self-test (#2688). Drives THIS script end to end into a temp dir and asserts the one
#    property whose absence was the defect: a PASS bundle and a FAIL bundle must not be
#    numerically identical.
#
#    It asserts on the BUNDLE THIS RUN WROTE, not on a fixture of what a bundle looks like.
#    The defect it guards against was invisible to every check in the repo precisely because
#    the shape was right and only the values were vacuous — so a fixture-shaped test would
#    have passed against the broken script too.
if [ "${1:-}" = "--self-test" ]; then
	fails=0
	tmp="$(mktemp -d)"
	trap 'rm -rf "$tmp"' EXIT
	_t() { # _t <name> <condition-description> <actual> <expected>
		if [ "$3" = "$4" ]; then
			echo "  ✓ $1"
		else
			echo "  ✗ $1 — expected $2 = '$4', got '$3'" >&2
			fails=$((fails + 1))
		fi
	}
	# Each capture gets its OWN output root. The first version of this helper shared one root and
	# disambiguated by `find | sort | tail -1` — which silently returned the PREVIOUS capture,
	# because every capture in a self-test stamps to the same UTC second. Two assertions then
	# compared a bundle against itself and one of them PASSED, on 'READ-FAILED' != '22'. A
	# harness that can pass for the wrong reason is worth less than no harness.
	_capture() { # _capture <label> <outcome> <summary-path-or-empty> [dimension] [test-log] → echoes the bundle dir
		local label="$1" outcome="$2" summary="$3" dimension="${4:-}" testlog="${5:-}" dir
		ALETHIA_E2E_PROOF_OUT_ROOT="$tmp/$label" \
			ALETHIA_E2E_PROOF_OUTCOME="$outcome" \
			ALETHIA_E2E_ARGOCD_SUMMARY="$summary" \
			ALETHIA_E2E_DIMENSION="$dimension" \
			ALETHIA_E2E_T2_TEST_LOG="$testlog" \
			E2E_DIMENSION="" \
			KUBECONFIG="" \
			PROVIDER=_selftest \
			bash "${BASH_SOURCE[0]}" _selftest "selftest-$label" >/dev/null 2>&1 || true
		dir="$(find "$tmp/$label/_selftest" -maxdepth 1 -mindepth 1 -type d 2>/dev/null | head -1)"
		[ -n "$dir" ] || { echo "capture-proof --self-test: capture '$label' produced no bundle" >&2; exit 1; }
		printf '%s' "$dir"
	}
	_field() { jq -r "$2 // \"null\"" "$1/provision-summary.json" 2>/dev/null || echo "READ-FAILED"; }

	command -v jq >/dev/null 2>&1 || { echo "capture-proof --self-test: jq is required" >&2; exit 1; }

	echo "capture-proof --self-test"

	# 1 · A converged run records what it asserted.
	printf '%s\n' '{"asserted_at":"2026-01-01T00:00:00Z","outcome":"converged","expected_total":22,"healthy_synced":22,"observed_total":24,"losers":[],"timeout_seconds":2100,"verdict":"22 of 22 expected Applications Healthy+Synced"}' >"$tmp/pass.json"
	pass_dir="$(_capture pass success "$tmp/pass.json")"
	_t "PASS bundle carries the asserted expected total" ".argocd_expected_total" "$(_field "$pass_dir" .argocd_expected_total)" "22"
	_t "PASS bundle carries the asserted converged count" ".argocd_healthy_synced_asserted" "$(_field "$pass_dir" .argocd_healthy_synced_asserted)" "22"
	_t "PASS bundle records the assertion outcome" ".argocd_assert_outcome" "$(_field "$pass_dir" .argocd_assert_outcome)" "converged"

	# 2 · A failed run records what it asserted TOO — and the numbers differ. This is the
	#     property that did not hold: both were 0/0.
	printf '%s\n' '{"asserted_at":"2026-01-01T00:00:00Z","outcome":"unconverged","expected_total":22,"healthy_synced":18,"observed_total":24,"losers":["loki","tempo","vault","velero"],"timeout_seconds":2100,"verdict":"18 of 22 expected Applications Healthy+Synced within 35m0s; 4 did not converge: loki, tempo, vault, velero"}' >"$tmp/fail.json"
	fail_dir="$(_capture fail failure "$tmp/fail.json")"
	_t "FAIL bundle carries its own converged count" ".argocd_healthy_synced_asserted" "$(_field "$fail_dir" .argocd_healthy_synced_asserted)" "18"
	_t "FAIL bundle records the assertion outcome" ".argocd_assert_outcome" "$(_field "$fail_dir" .argocd_assert_outcome)" "unconverged"

	# THE REGRESSION ITSELF. Before #2688 this comparison was 0 == 0 on both fields.
	p="$(_field "$pass_dir" .argocd_healthy_synced_asserted)"
	f="$(_field "$fail_dir" .argocd_healthy_synced_asserted)"
	# Both sides must be REAL numbers before their difference means anything. Without this, an
	# unreadable bundle compares unequal to a good one and the assertion passes having proved
	# nothing — which is exactly how the first draft of this very test reported green.
	if ! printf '%s' "$p" | grep -qE '^[0-9]+$' || ! printf '%s' "$f" | grep -qE '^[0-9]+$'; then
		echo "  ✗ a bundle carries no readable count (pass='$p' fail='$f') — the comparison would prove nothing" >&2
		fails=$((fails + 1))
	elif [ "$p" = "$f" ]; then
		echo "  ✗ a PASS bundle and a FAIL bundle are NUMERICALLY IDENTICAL (both argocd_healthy_synced_asserted=$p) — this is #2688 exactly" >&2
		fails=$((fails + 1))
	else
		echo "  ✓ a PASS bundle and a FAIL bundle differ numerically ($p vs $f)"
	fi

	# 3 · No summary ⇒ NULL and a stated 'unmeasured', never 0. Collapsing "not measured" into
	#     "measured zero" is the whole defect; a 0 here would let it back in through the door
	#     the fix just closed.
	none_dir="$(_capture none success "")"
	_t "an unmeasured run says so" ".argocd_assert_outcome" "$(_field "$none_dir" .argocd_assert_outcome)" "unmeasured"
	_t "an unmeasured run writes null, not 0" ".argocd_healthy_synced_asserted" "$(_field "$none_dir" .argocd_healthy_synced_asserted)" "null"
	_t "an untouched cluster probe writes null, not 0" ".nodes_ready" "$(_field "$none_dir" .nodes_ready)" "null"
	# And the verdict must not read like a counted one.
	case "$(_field "$none_dir" .argocd_verdict)" in
		*UNMEASURED*) echo "  ✓ an unmeasured verdict is worded as weaker than a counted one" ;;
		*) echo "  ✗ an unmeasured verdict reads identically to a counted one: $(_field "$none_dir" .argocd_verdict)" >&2; fails=$((fails + 1)) ;;
	esac

	# 4 · The bundle records WHICH CLAIM it makes (#3281). Without this the same fields read
	#     identically for an add-on sweep (where the ArgoCD convergence IS the verdict) and a floor
	#     run (where it is a supporting fact), so nothing downstream can tell a promotable bundle
	#     from an unpromotable one — which is how a cell went green on `unmeasured` counts.
	dim_dir="$(_capture dim success "$tmp/pass.json" addons)"
	_t "a bundle records the dimension it claims" ".dimension" "$(_field "$dim_dir" .dimension)" "addons"
	_t "an unstamped capture records null, not a guess" ".dimension" "$(_field "$none_dir" .dimension)" "null"
	# And the integrity checker must agree with the bundle the capture just wrote — the two are
	# only useful as a pair, and a fixture of what a bundle "looks like" would not prove that.
	if bash "$root/demos/proofs/check-proof-integrity.sh" "$dim_dir" >/dev/null 2>&1; then
		echo "  ✓ a measured addons bundle passes the integrity check"
	else
		echo "  ✗ a measured addons bundle was REFUSED by check-proof-integrity.sh" >&2
		fails=$((fails + 1))
	fi
	unmeasured_dim_dir="$(_capture dimnone success "" addons)"
	if bash "$root/demos/proofs/check-proof-integrity.sh" "$unmeasured_dim_dir" >/dev/null 2>&1; then
		echo "  ✗ an UNMEASURED addons bundle passed the integrity check — #3281 could recur" >&2
		fails=$((fails + 1))
	else
		echo "  ✓ an unmeasured addons bundle is refused by check-proof-integrity.sh"
	fi

	# 5 · A REFUSAL LEAVES A TRACE (#3418 follow-up). The convergence summary is written by a
	#     deferred writer that REFUSES a vacuous overwrite of a measured one — the right call, and
	#     the bundle keeps its real numbers. But the refusal is announced only on stderr, and the
	#     assertions extract above is a grep with a fixed alternation: `argocd assert:` matched none
	#     of its branches, so the bundle shipped `converged` with nothing recording that a second
	#     call asserted nothing over an empty set. A run that partly asserted nothing then reads
	#     exactly like one that asserted everything, which is the shape this whole block exists for.
	#
	#     The workflow tees the go-test stream with `2>&1`, so the line IS in the log; only the
	#     filter dropped it.
	printf '%s\n' \
		'=== RUN   TestT2RealCloudProvisioning' \
		'    t2_provision_test.go:1: some ordinary progress chatter that is not an assertion' \
		'argocd assert: addons asserted nothing over an empty set; keeping the measured summary already at /tmp/argocd-summary.json rather than overwriting it' \
		'--- PASS: TestT2RealCloudProvisioning (1200.00s)' \
		>"$tmp/refusal.log"
	refusal_dir="$(_capture refusal success "$tmp/pass.json" addons "$tmp/refusal.log")"
	if [ -s "$refusal_dir/assertions.txt" ] && grep -q 'asserted nothing over an empty set' "$refusal_dir/assertions.txt"; then
		echo "  ✓ a refusal to overwrite a measured summary is recorded in the bundle"
	else
		echo "  ✗ the bundle carries NO trace of the refusal — it reads as a run that asserted everything" >&2
		fails=$((fails + 1))
	fi
	# NEGATIVE CONTROL, and the reason the assertion above means anything: the extract must still
	# be a FILTER. Widening the alternation until it matches everything would satisfy the check
	# above while turning assertions.txt into a copy of the log — the payload the block's own
	# comment refuses. So a non-assertion line from the same log must NOT appear.
	if [ -f "$refusal_dir/assertions.txt" ] && grep -q 'ordinary progress chatter' "$refusal_dir/assertions.txt"; then
		echo "  ✗ assertions.txt captured a non-assertion line — the extract is no longer a filter" >&2
		fails=$((fails + 1))
	else
		echo "  ✓ the extract stays selective: ordinary chatter is not captured"
	fi

	# 6 · AN ABSTENTION LEAVES A TRACE (#3472). Same defect class as 5, one guard further on. The
	#     stale-exclusion ratchet ABSTAINS instead of firing when an add-on's Healthy is recorded
	#     fail-open on this cloud (external-dns on aws: the pod is Ready and every Route53 write is
	#     denied). The abstention is REPORTED on stderr precisely so that "the ratchet did not fire"
	#     cannot render as "the ratchet found nothing wrong" — but the alternation above decides
	#     what outlives the run, and an abstention it does not match survives only in a CI log that
	#     expires in 30 days. The committed bundle would then read exactly like a run where every
	#     exclusion was re-validated.
	#
	#     This case pins the coupling itself, not the wording: the message carries the
	#     `argocd assert: ` prefix ONLY because this filter is what captures it, and nothing else
	#     in the tree records that dependency.
	printf '%s\n' \
		'=== RUN   TestT2RealCloudProvisioning' \
		'    t2_provision_test.go:1: some ordinary progress chatter that is not an assertion' \
		'argocd assert: stale-exclusion check ABSTAINED on 1 add-on(s) that are Healthy+Synced — their health is fail-open, so it is not evidence they work:' \
		'--- PASS: TestT2RealCloudProvisioning (1200.00s)' \
		>"$tmp/abstain.log"
	abstain_dir="$(_capture abstain success "$tmp/pass.json" addons "$tmp/abstain.log")"
	if [ -s "$abstain_dir/assertions.txt" ] && grep -q 'ABSTAINED on 1 add-on' "$abstain_dir/assertions.txt"; then
		echo "  ✓ a stale-exclusion abstention is recorded in the bundle"
	else
		echo "  ✗ the bundle carries NO trace of the abstention — it reads as a run that re-validated every exclusion" >&2
		fails=$((fails + 1))
	fi

	# 7 · THE RECEIPT A BUNDLE CLAIMS IS THE APPLY'S, NOT THE DRY RUN'S. cli-demo plans before it
	#     applies, and both sign a receipt; the dry run's comes first in the log. Shape copied from
	#     run 36560987784's runner log, where `head -1` picked the dry run.
	printf '%s\n' \
		'Evidence receipt signed (key dde43f0644284c12, plan sha256 6299b3517874…)' \
		'Dry-run complete. Plan and cost analysis finished.' \
		'Evidence receipt signed (key dde43f0644284c12, plan sha256 fa541c3d171d…)' \
		'Applying OpenTofu changes...' \
		'Apply complete! Resources: 22 added, 0 changed, 0 destroyed.' \
		'Evidence receipt signed (key dde43f0644284c12, plan sha256 1aa415750fee…)' \
		'Applying OpenTofu changes...' \
		>"$tmp/cli-demo-runner.log"
	cli_dir="$(ALETHIA_E2E_T2_RUNNER_LOG="$tmp/cli-demo-runner.log" _capture clidemo success "$tmp/pass.json" cli-demo)"
	_t "the bundle claims the first APPLIED plan, not the dry run's" ".receipt_plan_sha256" "$(_field "$cli_dir" .receipt_plan_sha256)" "fa541c3d171d"
	# NEGATIVE CONTROL: a log whose only receipt is a dry run has no applied plan to claim.
	printf '%s\n' \
		'Evidence receipt signed (key dde43f0644284c12, plan sha256 6299b3517874…)' \
		'Dry-run complete. Plan and cost analysis finished.' \
		>"$tmp/dryrun-only.log"
	dry_dir="$(ALETHIA_E2E_T2_RUNNER_LOG="$tmp/dryrun-only.log" _capture dryonly success "$tmp/pass.json" cli-demo)"
	case "$(_field "$dry_dir" .receipt_plan_sha256)" in
		6299b3517874) echo "  ✗ a dry-run-only log claimed the dry run's plan as the applied one" >&2; fails=$((fails + 1)) ;;
		READ-FAILED) echo "  ✗ the dry-run-only bundle is unreadable — the check above proves nothing" >&2; fails=$((fails + 1)) ;;
		*) echo "  ✓ a dry-run-only log claims no applied plan" ;;
	esac

	# 8 · A LATER RECEIPT IS NOT THE CLAIMED ONE (#5087/#5088, run 36652642517 aws). The DB is
	#     modelled as the real storage, not as the answers the capture expects: rows of
	#     public.jobs, each with ONE execution_metadata that the runner's posts jsonb-MERGE into
	#     (update_job_status's `||`). The stub psql evaluates the capture's queries over those rows.
	#
	#     The shape: the cluster DEPLOY applied plan A, was requeued by recover_stale_jobs
	#     (attempts=1), and its re-run applied plan B — whose post REPLACED A's receipt on the same
	#     row. A BYO-IaC DEPLOY created later carries plan C. The runner log claims A. Neither B
	#     nor C may be shipped as A's receipt.
	stub="$tmp/stubbin"
	mkdir -p "$stub"
	cat >"$stub/psql" <<'STUB'
#!/usr/bin/env bash
# Evaluates capture-proof.sh's three queries over $CAPTURE_SELFTEST_JOBS (a JSON array of
# public.jobs rows). Anything else is an error, so a changed query fails loudly, not silently.
set -euo pipefail
sql="${3:-}"
rows="$CAPTURE_SELFTEST_JOBS"
id="$(printf '%s' "$sql" | sed -n "s/.*WHERE id='\([^']*\)'.*/\1/p")"
case "$sql" in
	*json_agg*"job_type='DEPLOY'"*)
		jq -c '[.[] | select(.job_type == "DEPLOY")] | sort_by(.created_at)
			| map({id, attempts, has_receipt: (.execution_metadata | has("verify_receipt")),
			       plan_sha256: .execution_metadata.verify_receipt.receipt.plan_sha256})' "$rows" ;;
	*"execution_metadata->'verify_receipt'"*"WHERE id="*)
		jq -c --arg id "$id" '[.[] | select(.id == $id)][0].execution_metadata.verify_receipt // null' "$rows" ;;
	*"execution_metadata->'verify_result'"*"WHERE id="*)
		jq -c --arg id "$id" '[.[] | select(.id == $id)][0].execution_metadata.verify_result // null' "$rows" ;;
	*) echo "stub psql: unmodelled query: $sql" >&2; exit 1 ;;
esac
STUB
	chmod +x "$stub/psql"
	sha_a="5a9ab389ab2e0000000000000000000000000000000000000000000000000001"
	sha_b="b133b4dc673a009e59d3b33a464e5d5d7a10e4da3778c012d2feb5541a787db8"
	sha_c="1b255f650fa09c865cb37e6971ed3001708767a1bbb58800053658be0b2acb83"
	sha_p="e41d442df4540000000000000000000000000000000000000000000000000002"
	_post() { jq -nc --arg s "$1" '{verify_receipt:{key_id:"db70de7a6d85898b",receipt:{plan_sha256:$s}},verify_result:{pass:3,plan:$s}}'; }
	# The cluster row's metadata is its two runs' posts MERGED in order — the storage, not a guess.
	jq -n --argjson a "$(_post "$sha_a")" --argjson b "$(_post "$sha_b")" \
		--argjson c "$(_post "$sha_c")" --argjson p "$(_post "$sha_p")" '[
		{id:"5bfa7c79-fffb-4c77-ab9a-524834119efb", job_type:"PLAN",   created_at:"2026-09-30T01:25:00Z", attempts:0, execution_metadata:$p},
		{id:"a7b4e89b-7428-4914-b84d-57764e24916b", job_type:"DEPLOY", created_at:"2026-09-30T01:27:00Z", attempts:1, execution_metadata:($a + $b)},
		{id:"0505e209-de0f-4221-a4c0-98f8d90cbccf", job_type:"DEPLOY", created_at:"2026-09-30T01:52:00Z", attempts:0, execution_metadata:$c}
	]' >"$tmp/jobs-rerun.json"
	printf '%s\n' \
		'Evidence receipt signed (key db70de7a6d85898b, plan sha256 e41d442df454…)' \
		'Dry-run complete. Plan and cost analysis finished.' \
		'Evidence receipt signed (key db70de7a6d85898b, plan sha256 5a9ab389ab2e…)' \
		'Applying OpenTofu changes...' \
		'Apply complete! Resources: 116 added, 0 changed, 0 destroyed.' \
		'Evidence receipt signed (key db70de7a6d85898b, plan sha256 b133b4dc673a…)' \
		'Applying OpenTofu changes...' \
		'Apply complete! Resources: 0 added, 0 changed, 0 destroyed.' \
		'Evidence receipt signed (key db70de7a6d85898b, plan sha256 1b255f650fa0…)' \
		'Applying OpenTofu changes...' \
		>"$tmp/rerun-runner.log"
	rerun_dir="$(PATH="$stub:$PATH" ALETHIA_DATABASE_URL="postgres://selftest" CAPTURE_SELFTEST_JOBS="$tmp/jobs-rerun.json" \
		ALETHIA_E2E_T2_RUNNER_LOG="$tmp/rerun-runner.log" _capture rerun success "$tmp/pass.json" cli-demo)"
	_t "the re-run bundle still claims the plan that built the cluster" ".receipt_plan_sha256" "$(_field "$rerun_dir" .receipt_plan_sha256)" "5a9ab389ab2e"
	if [ -f "$rerun_dir/receipt.json" ]; then
		echo "  ✗ the bundle claims plan 5a9ab389ab2e but ships a receipt for $(jq -r '.receipt.plan_sha256[0:12]' "$rerun_dir/receipt.json" 2>/dev/null) — a later receipt was taken for the claimed one" >&2
		fails=$((fails + 1))
	else
		echo "  ✓ no DEPLOY row carries the claimed receipt, so none is shipped (not the re-run's, not the BYO-IaC one)"
	fi
	if [ -f "$rerun_dir/verify-result.json" ]; then
		echo "  ✗ verify-result.json was shipped for a job whose receipt is not the claimed plan's" >&2
		fails=$((fails + 1))
	else
		echo "  ✓ verify-result.json is withheld with it"
	fi
	if [ -s "$rerun_dir/receipt.note" ] && grep -q 'a7b4e89b-7428-4914-b84d-57764e24916b' "$rerun_dir/receipt.note" \
		&& grep -q 'attempts>0' "$rerun_dir/receipt.note"; then
		echo "  ✓ the bundle records WHY it carries no receipt, naming the re-run row"
	else
		echo "  ✗ the bundle carries no receipt and no receipt.note saying why — absence would read as evidence" >&2
		fails=$((fails + 1))
	fi
	# POSITIVE CONTROL — the same storage, but the cluster row was NOT re-run, so it still carries
	# A. Without this, a capture that never pulls any receipt would pass every check above.
	jq -n --argjson a "$(_post "$sha_a")" --argjson c "$(_post "$sha_c")" --argjson p "$(_post "$sha_p")" '[
		{id:"5bfa7c79-fffb-4c77-ab9a-524834119efb", job_type:"PLAN",   created_at:"2026-09-30T01:25:00Z", attempts:0, execution_metadata:$p},
		{id:"0505e209-de0f-4221-a4c0-98f8d90cbccf", job_type:"DEPLOY", created_at:"2026-09-30T01:52:00Z", attempts:0, execution_metadata:$c},
		{id:"a7b4e89b-7428-4914-b84d-57764e24916b", job_type:"DEPLOY", created_at:"2026-09-30T01:27:00Z", attempts:0, execution_metadata:$a}
	]' >"$tmp/jobs-once.json"
	once_dir="$(PATH="$stub:$PATH" ALETHIA_DATABASE_URL="postgres://selftest" CAPTURE_SELFTEST_JOBS="$tmp/jobs-once.json" \
		ALETHIA_E2E_T2_RUNNER_LOG="$tmp/rerun-runner.log" _capture once success "$tmp/pass.json" cli-demo)"
	_t "a row that still carries the claimed receipt is the one shipped" "receipt.json plan" \
		"$(jq -r '.receipt.plan_sha256 // "none"' "$once_dir/receipt.json" 2>/dev/null || echo none)" "$sha_a"
	_t "verify-result.json comes from the same row" "verify-result.json plan" \
		"$(jq -r '.plan // "none"' "$once_dir/verify-result.json" 2>/dev/null || echo none)" "$sha_a"
	if bash "$root/demos/proofs/check-proof-integrity.sh" "$once_dir" >/dev/null 2>&1; then
		echo "  ✓ the pinned bundle passes the integrity check"
	else
		echo "  ✗ the pinned bundle was REFUSED by check-proof-integrity.sh" >&2
		fails=$((fails + 1))
	fi

	# 9 · STARTER TEMPLATES (#4113): the assert-time summary is folded into the bundle and named in
	#     the verdict — and its ABSENCE leaves no file, rather than an empty one reading as a claim.
	printf '%s\n' '{"issue":"#4113","verdict":"PASS","templates":[{"template":"apps","verdict":"PASS","commit":"cfe20cf21f03ac6e87ca0be5ebc65939c88daef6","applications":[]},{"template":"chart","verdict":"PASS","applications":[]},{"template":"ai","verdict":"PASS","applications":[]}]}' >"$tmp/templates.json"
	tpl_dir="$(ALETHIA_E2E_TEMPLATES_SUMMARY="$tmp/templates.json" _capture templates success "$tmp/pass.json" templates)"
	_t "the templates summary is folded into the bundle" "templates-summary.json verdict" \
		"$(jq -r '.verdict // "none"' "$tpl_dir/templates-summary.json" 2>/dev/null || echo none)" "PASS"
	if grep -q '^templates: PASS — apps=PASS chart=PASS ai=PASS$' "$tpl_dir/VERDICT.txt" 2>/dev/null; then
		echo "  ✓ VERDICT.txt names every template's verdict"
	else
		echo "  ✗ VERDICT.txt does not name the templates' verdicts: $(grep '^templates:' "$tpl_dir/VERDICT.txt" 2>/dev/null)" >&2
		fails=$((fails + 1))
	fi
	if [ -e "$pass_dir/templates-summary.json" ]; then
		echo "  ✗ a bundle with no templates summary carries a templates-summary.json anyway" >&2
		fails=$((fails + 1))
	else
		echo "  ✓ no templates summary, no templates-summary.json"
	fi

	# 10 · KUBECONFIG MINT TIERS (#5287): the summary is folded into the bundle and its verdict line
	#      lands in VERDICT.txt — and its absence says n/a rather than leaving a file behind.
	kc_line='✅ kubeconfig-mint (runner-channel): readonly/static PASS · admin/static PASS · private_endpoint=false · canary clean=true'
	jq -n --arg v "$kc_line" '{enabled:true,provider:"hetzner",driver:"runner-channel",private_endpoint:false,tiers:[],canary_clean:true,verdict:$v}' >"$tmp/kubeconfig-mint.json"
	kc_dir="$(ALETHIA_E2E_KUBECONFIG_MINT_SUMMARY="$tmp/kubeconfig-mint.json" _capture kcmint success "$tmp/pass.json" floor)"
	_t "the kubeconfig-mint summary is folded into the bundle" "kubeconfig-mint-summary.json driver" \
		"$(jq -r '.driver // "none"' "$kc_dir/kubeconfig-mint-summary.json" 2>/dev/null || echo none)" "runner-channel"
	if grep -qF "kubeaccess-mint: $kc_line" "$kc_dir/VERDICT.txt" 2>/dev/null; then
		echo "  ✓ VERDICT.txt carries the kubeconfig-mint verdict"
	else
		echo "  ✗ VERDICT.txt does not carry the kubeconfig-mint verdict: $(grep '^kubeaccess-mint:' "$kc_dir/VERDICT.txt" 2>/dev/null)" >&2
		fails=$((fails + 1))
	fi
	if [ -e "$pass_dir/kubeconfig-mint-summary.json" ] || ! grep -q '^kubeaccess-mint: n/a' "$pass_dir/VERDICT.txt" 2>/dev/null; then
		echo "  ✗ a bundle with no kubeconfig-mint summary carries one anyway, or does not say n/a" >&2
		fails=$((fails + 1))
	else
		echo "  ✓ no kubeconfig-mint summary: no file, and VERDICT.txt says n/a"
	fi

	# 10b · THE TRIPWIRE OVER OUR OWN BUNDLES. _capture swallows the capture's exit status, and a
	#       self-test bundle lives outside demos/proofs/, so when assert_grep_clean fails the capture
	#       refuses to delete it and exits 1 — the files survive and every check above still passes.
	#       That is how a `kubeconfig-mint:` VERDICT label (#5334) reached the nightly, where the
	#       same tripwire withheld every bundle. Run it here, on a bundle with the mint verdict and
	#       one without, so a label that collides with the denylist fails on every PR.
	for clean_dir in "$kc_dir" "$pass_dir"; do
		if assert_grep_clean "$clean_dir" 2>/dev/null; then
			echo "  ✓ the secret tripwire passes its own bundle ($(basename "$(dirname "$(dirname "$clean_dir")")"))"
		else
			echo "  ✗ the secret tripwire REFUSES a self-test bundle a real capture would withhold ($clean_dir)" >&2
			fails=$((fails + 1))
		fi
	done

	if [ "$fails" -ne 0 ]; then
		echo "capture-proof --self-test: $fails assertion(s) FAILED" >&2
		exit 1
	fi
	echo "capture-proof --self-test: OK"
	exit 0
fi

provider="${1:-${PROVIDER:-}}"
run_tag="${2:-${ALETHIA_E2E_PROOF_RUN_TAG:-local-$(date -u +%Y%m%dT%H%M%SZ)}}"
outcome="${ALETHIA_E2E_PROOF_OUTCOME:-unknown}"
runner_log="${ALETHIA_E2E_T2_RUNNER_LOG:-}"
region="${ALETHIA_E2E_REGION:-${ALETHIA_E2E_HCLOUD_REGION:-unknown}}"
cluster="${ALETHIA_E2E_CLUSTER:-unknown}"
start_epoch="${ALETHIA_E2E_PROOF_START_EPOCH:-}"

if [ -z "$provider" ]; then
	echo "usage: capture-proof.sh <provider> [run-tag]  (or set PROVIDER)" >&2
	exit 2
fi

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
# The output root is overridable ONLY so `--self-test` can drive this script end to end into a
# temp dir. It is never set by the workflow. A self-test that wrote into demos/proofs/ would
# either pollute the committed bundles or need an `rm -rf` aimed at the directory holding every
# proof this programme owns — and the tripwire at the bottom of this file already deletes a
# bundle on one path, which is exactly the kind of aim that must not be pointed at real evidence.
out="${ALETHIA_E2E_PROOF_OUT_ROOT:-$root/demos/proofs}/$provider/$stamp"
mkdir -p "$out"
echo "→ capturing T2 proof v2 for $provider (outcome=$outcome) into $out"

# ── Build the exact-value secret redaction list from the run's creds. These VALUES are
#    redacted wherever they surface (a token echoed into a manifest/log). Never captured.
#    Exact-string redaction is the strongest guarantee (independent of the key-name denylist),
#    so we feed it every credential the run holds: the Hetzner token, the A0.6 git token, and —
#    for the aws path — the short-lived AWS session credentials the OIDC step exports.
#    The list itself lives in scrub.sh so scrub-runner-log.sh builds the IDENTICAL one; when
#    these drifted, one artifact was scrubbed and its sibling was not (#1854). ──
scrub_literals_from_env

# ── Runner-log stage detection: how far the deploy spine actually got (the failure-stage
#    for a red night; confirmation of each gate for a green one). Markers are the stdout
#    banners the provisioner + tofu emit (packages/core/provisioner/deploy.go). ──
have_log=0
[ -n "$runner_log" ] && [ -f "$runner_log" ] && have_log=1

log_has() { [ "$have_log" = 1 ] && grep -qF -- "$1" "$runner_log"; }

deploy_stage="queued"
log_has "Starting deployment for project" && deploy_stage="planning"
log_has "Applying OpenTofu changes" && deploy_stage="applying"
log_has "Apply complete!" && deploy_stage="applied"
log_has "Deployment completed successfully." && deploy_stage="deployed"
log_has "ArgoCD installed." && deploy_stage="argocd-installed"
log_has "ArgoCD ready" && deploy_stage="argocd-ready"

# Structured facts extracted from the log (numbers/hashes only — no secret surface).
extract_int() { [ "$have_log" = 1 ] && grep -oE "$1" "$runner_log" | grep -oE '[0-9]+' | head -1 || true; }
resources_added="$(extract_int 'Apply complete! Resources: [0-9]+ added')"
resources_destroyed="$(extract_int 'Destroy complete! Resources: [0-9]+ destroyed')"
# receipt_plan_for_first_apply <log> — prints the plan sha of the first receipt that an APPLY
# followed. The first receipt in the log is not that: cli-demo runs `alethia plan --wait` before
# `apply`, and the dry run signs a receipt too ("Dry-run complete." follows it, never "Applying").
# Taking `head -1` reported that dry-run plan as the one this bundle proves, while the DEPLOY-job
# receipt pulled below attested the real apply, so check-proof-integrity.sh refused the first
# green cli-demo bundle (run 36560987784: dry run 6299b3517874, apply fa541c3d171d).
receipt_plan_for_first_apply() {
	awk '
		/Evidence receipt signed/ { if (match($0, /plan sha256 [0-9a-f]+/)) { s = substr($0, RSTART + 12, RLENGTH - 12) } ; next }
		/Dry-run complete/ { s = ""; next }
		/Applying OpenTofu changes/ { if (s != "") { print s; exit } }
	' "$1" 2>/dev/null || true
}
receipt_signed=false
receipt_plan_sha=""
if log_has "Evidence receipt signed"; then
	receipt_signed=true
	receipt_plan_sha="$(receipt_plan_for_first_apply "$runner_log")"
fi
destroyed=false
log_has "Destroy complete!" && destroyed=true

# ── Scrubbed runner-log highlights: only the known-safe banner lines, then scrubbed as a
#    backstop. We do NOT dump the whole log into the committable bundle (the raw log is a
#    separate, short-retention debug artifact). ──
if [ "$have_log" = 1 ]; then
	# The length cap is load-bearing. `reachab` matched the word "reachable" inside a resource
	# DESCRIPTION in the `tofu show -json` plan the harness writes to the runner log — one 148 KB
	# line, and the only one of these ten patterns that matched it. So azure's "highlights" file
	# WAS the entire plan (run 30882660761). A highlight is a sentence; anything longer is a
	# payload, and the payload already has its own home in the separate runner-log artifact.
	# `DEPLOY FAILED ON CLOUD CAPACITY:` is the runner's verdict on a deploy the cloud refused for want
	# of room for the size (#9543, provisioner.CapacityVerdictBanner). scripts/e2e/nightly-rollup.sh
	# reads it from this file to report the leg as CAPACITY rather than as a product red.
	grep -E 'Starting deployment|Applying OpenTofu|Apply complete!|Verification (gate|override)|Evidence receipt (signed|built)|Deployment completed|ArgoCD (installed|ready)|Destroy complete!|reachab|Ready|DEPLOY FAILED ON CLOUD CAPACITY:' "$runner_log" 2>/dev/null \
		| awk 'length($0) <= 2000' \
		| scrub_stream >"$out/summary.txt" || true
fi

# ── assertions.txt — WHAT THE TEST ASSERTED, in the bundle rather than in an expiring log. ──
#
#    The first CI-captured bundle (hetzner/byo, 2026-08-25T175213Z) claimed a PASS whose only
#    evidence was `--- PASS: TestT2RealCloudProvisioning` in the run log. That line was in no
#    committed file: summary.txt is built from ALETHIA_E2E_T2_RUNNER_LOG, which is the RUNNER's
#    deployment stream and carries no test output at all. Every numeric in provision-summary.json
#    was 0 for that run because `cluster_live_at_capture` was false — the capture happens after
#    teardown — so the verdicts read "(T2-asserted)" and the assertion itself lived only in a CI
#    log on 30-day retention.
#
#    `bundleKind()` asks whether the bundle is a committed path that EXISTS, not whether it
#    contains anything. So that row passes the mechanical check today and becomes unverifiable in
#    a month — the same shape as the run-tag PASSes retracted in July, arriving through a door the
#    check does not watch.
#
#    Highlights, not the whole stream, for the reason the summary block above learned the hard
#    way: a committed bundle is not the place for a payload, and the raw log already has its own
#    short-retention artifact. What goes in is the verdict line and the scenario DECISIONS —
#    which cell was asserted, and which were skipped and why.
if [ -n "${ALETHIA_E2E_T2_TEST_LOG:-}" ] && [ -r "${ALETHIA_E2E_T2_TEST_LOG}" ]; then
	grep -E -- '--- (PASS|FAIL|SKIP): |^(ok|FAIL|PASS)\b|asserting ArgoCD Applications|A0\.[0-9]+[: ]|#(1773|1511|1268|2503): |soak [0-9]+s:|ArgoCD .*(Healthy|Synced)|argocd assert: ' \
		"${ALETHIA_E2E_T2_TEST_LOG}" 2>/dev/null \
		| awk 'length($0) <= 2000' \
		| scrub_stream >"$out/assertions.txt" || true
	# An EMPTY file is worse than none: it looks like a bundle that recorded nothing rather than a
	# capture that found nothing, and this whole block exists because absence read as evidence.
	if [ ! -s "$out/assertions.txt" ]; then
		rm -f "$out/assertions.txt"
		echo "capture-proof: WARNING — the go-test log matched no assertion lines; assertions.txt omitted rather than committed empty" >&2
	fi
else
	echo "capture-proof: WARNING — ALETHIA_E2E_T2_TEST_LOG unset or unreadable; this bundle carries NO test assertions and its verdict cannot be checked from the tree" >&2
fi

# ── Cluster state — the honest "SUCCESS = a working cluster" evidence. BEST-EFFORT: the T2
#    test tears the cluster down IN-PROCESS (t.Cleanup → RunDestroy) when the go-test step
#    ends, BEFORE this step — so on the nightly the cluster is usually already gone by now.
#    We therefore PROBE liveness first and only dump live state if it still answers (a local
#    run without teardown, or a failure that skipped destroy). When it's gone, the structured
#    summary (runner log + DB receipt) and the T2 outcome carry the proof instead. Every
#    captured file is scrubbed. ──
# EMPTY, not 0 (#2688). These three are LIVE-PROBE counts, and on the nightly the probe never
# gets to run — so 0 was never an observation, it was the absence of one, and it rendered
# identically in a PASS bundle and a FAIL bundle. Empty here becomes `null` in the JSON below,
# which is the only value that says "not measured". The assertion-time counts folded in further
# down are what carry the real number.
nodes_ready=""
argocd_total=""
argocd_ok=""
cluster_live=false
if [ -n "${KUBECONFIG:-}" ] && [ -f "${KUBECONFIG:-/nonexistent}" ] && kubectl get nodes --request-timeout=15s >/dev/null 2>&1; then
	cluster_live=true
	export KUBECONFIG
	kubectl get nodes -o wide >"$out/nodes.txt" 2>&1 || true
	kubectl get pods -A -o wide >"$out/pods.txt" 2>&1 || true
	kubectl -n kube-system get pods -o wide >"$out/kube-system.txt" 2>&1 || true
	kubectl get applications -n argocd -o wide >"$out/argocd-apps.txt" 2>&1 || true
	kubectl version -o yaml >"$out/version.yaml" 2>&1 || true
	for f in nodes.txt pods.txt kube-system.txt argocd-apps.txt version.yaml; do
		[ -f "$out/$f" ] && scrub_file "$out/$f"
	done
	[ -f "$out/nodes.txt" ] && nodes_ready="$(grep -cE '[[:space:]]Ready[[:space:]]' "$out/nodes.txt" || true)"
	if [ -f "$out/argocd-apps.txt" ]; then
		# Lines carrying both a Healthy and a Synced column = converged Applications.
		argocd_total="$(grep -cE 'Healthy|Degraded|Progressing|Missing|Unknown' "$out/argocd-apps.txt" || true)"
		argocd_ok="$(grep -cE 'Healthy[[:space:]]+Synced' "$out/argocd-apps.txt" || true)"
	fi
else
	echo "cluster no longer reachable (torn down in-process at T2 end, or never came up) — live state skipped; proof rests on the T2 outcome + runner log + DB receipt" >"$out/cluster-state.note"
fi

# ── Best-effort: pull the signed verify receipt + control report from the control-plane DB.
#    These are non-secret (an ed25519 signature over the plan sha + per-control verdicts) and
#    are the headline "inspected, not vacuous" artifact. The runner already scrubbed the
#    metadata at the source (A0.0); we pull only these two sub-objects and scrub again. ──
#
#    WHICH DEPLOY JOB — `LIMIT 1` WITH NO `ORDER BY` IS NOT A CHOICE, IT IS A COIN TOSS.
#
#    A T2 run writes SEVERAL DEPLOY rows: the cluster apply, the BYO-IaC apply, and a heal. The
#    old query was `WHERE job_type='DEPLOY' LIMIT 1` — no ordering, no filter — so Postgres was
#    free to return any of them, and the two pulls could even return DIFFERENT rows. Three
#    consecutive proof bundles committed evidence for the wrong job:
#
#      aws/20260828T125612Z   receipt.json is the BYO-IaC apply's (plan 518bc1b06763…) while
#                             VERDICT.txt names the floor plan (57afd9885b42…)
#      aws/20260828T125612Z   verify-result.json says pass=3 not_evaluable=0; the floor deploy's
#                             own gate line in the SAME bundle says pass=2 not_evaluable=2
#      gcp/20260828T124233Z   a BYO row has no verify_receipt → null → the drop loop below
#      gcp/20260828T120037Z   deleted the file, so VERDICT.txt asserts signed=true over a
#                             bundle that ships no receipt at all
#
#    A signature over a plan the bundle does not claim verifies nothing about the cell being
#    proven, and it is worse than no receipt, because it looks like one.
#
#    So: pin to the job whose receipt covers THE PLAN THIS BUNDLE REPORTS — $receipt_plan_sha,
#    read from the runner log above and printed in VERDICT.txt and provision-summary.json — and
#    pull BOTH artifacts from that single id so they cannot disagree with each other.
if [ -n "${ALETHIA_DATABASE_URL:-}" ] && command -v psql >/dev/null 2>&1; then
	receipt_job=""
	# $receipt_plan_sha IS A PREFIX, NOT THE SHA. The runner logs `plan sha256 <12 hex>` — a
	# TRUNCATED display form — while the receipt stores the full 64. The first version of this
	# pin got that wrong twice over and was inert on every real run: a `{16,128}` length guard
	# rejected the 12-char value outright, so the query never ran, and had it run, `= '<12>'`
	# against a 64-char column could not have matched either. Every bundle silently took the
	# fallback while the code read as though it were pinning. Caught on #3169, not by the tests
	# I wrote — those used a 16-char fixture and a stub that matched on the SHAPE of the query
	# rather than on the shape of the data.
	#
	# So: accept 8-64 hex, and compare by PREFIX (jq `startswith` below). 12 hex is 48 bits —
	# ample against the handful of DEPLOY rows in one run, and the rows arrive ordered by
	# `created_at ASC`, so the first match settles a tie deterministically.
	#
	# WHERE THE RECEIPT LIVES, AND WHY IT CAN BE GONE (#5087/#5088, run 36652642517).
	#
	# The receipt is ONE key on ONE row: the runner posts it at the end of the deploy stage
	# (postDeployMetadata → update_job_status), which jsonb-MERGES it into public.jobs
	# .execution_metadata. There is no history. So when a DEPLOY row runs twice, the second run's
	# receipt REPLACES the first's on the same row — and a row does run twice: recover_stale_jobs
	# requeues a CLAIMED/PROCESSING job whose runner stopped heartbeating (attempts+1, runner_id
	# cleared), the first run's closing posts are then refused ("not owned by this runner") and
	# dropped, and the runner claims the same id again. On 36652642517 aws that is exactly what
	# happened: job a7b4e89b applied 116 resources under plan 5a9ab389ab2e, was requeued ~15m after
	# its claim, and its re-run — a 0-add apply under plan b133b4dc673a — is the receipt the row
	# carries. The 5a9ab receipt was never persisted anywhere.
	#
	# The old fallback then took "the earliest receipt-bearing DEPLOY", which was that same row,
	# and shipped b133's receipt under a bundle claiming 5a9ab. check-proof-integrity.sh refused it
	# — correctly — but the capture had already committed the mismatch into the bundle.
	#
	# So the rule is: when this bundle CLAIMS a plan, it ships that plan's receipt or NONE. The
	# selection runs over the rows as DATA (one query, the decision in jq below) rather than over a
	# series of SQL filters, so the self-test drives this exact decision against modelled rows.
	# The fallback survives only for a bundle that claims no plan, where there is nothing for a
	# receipt to contradict.
	deploy_rows=""
	if command -v jq >/dev/null 2>&1; then
		deploy_rows="$(psql "$ALETHIA_DATABASE_URL" -tAc \
			"SELECT COALESCE(json_agg(json_build_object(
			           'id', id,
			           'attempts', attempts,
			           'has_receipt', execution_metadata ? 'verify_receipt',
			           'plan_sha256', execution_metadata->'verify_receipt'->'receipt'->>'plan_sha256')
			         ORDER BY created_at ASC), '[]'::json)
			   FROM public.jobs WHERE job_type='DEPLOY'" 2>/dev/null || true)"
		printf '%s' "$deploy_rows" | jq -e 'type == "array"' >/dev/null 2>&1 || deploy_rows=""
	else
		echo "::warning::capture-proof: jq is not installed, so the DEPLOY rows cannot be matched to the plan this bundle claims — no receipt is pulled."
	fi

	if [ -n "$deploy_rows" ]; then
		if printf '%s' "$receipt_plan_sha" | grep -qE '^[0-9a-f]{8,64}$'; then
			receipt_job="$(printf '%s' "$deploy_rows" | jq -r --arg p "$receipt_plan_sha" \
				'[.[] | select((.plan_sha256 // "") | startswith($p))][0].id // empty')"
			if [ -z "$receipt_job" ]; then
				# Name what the rows DO carry, and which were re-run: that is the difference between
				# "the receipt was overwritten" and "the capture is looking in the wrong place".
				carried="$(printf '%s' "$deploy_rows" | jq -r \
					'[.[] | select(.has_receipt) | "\(.id) plan=\((.plan_sha256 // "none")[0:12]) attempts=\(.attempts)"] | join("; ")')"
				rerun="$(printf '%s' "$deploy_rows" | jq -r '[.[] | select((.attempts // 0) > 0) | .id] | join(", ")')"
				msg="no DEPLOY job carries a receipt for plan ${receipt_plan_sha}, the plan this bundle reports — so this bundle ships NO receipt.json or verify-result.json rather than one for a different plan. Receipt-bearing DEPLOY rows: ${carried:-none}."
				[ -n "$rerun" ] && msg="$msg Requeued and re-run (attempts>0): ${rerun} — a re-run's receipt REPLACES the first run's on the same row, so the claimed receipt was overwritten or never persisted."
				echo "::warning::capture-proof: $msg"
				printf '%s\n' "$msg" | scrub_stream >"$out/receipt.note"
			fi
		elif [ -n "$receipt_plan_sha" ]; then
			echo "::warning::capture-proof: the claimed plan '${receipt_plan_sha}' is not 8-64 hex, so no receipt can be matched to it — none is pulled."
			printf 'the claimed plan %s is not 8-64 hex; no receipt was matched to it\n' "$receipt_plan_sha" | scrub_stream >"$out/receipt.note"
		else
			# No claimed plan (no runner log, or no applied receipt in it): the EARLIEST DEPLOY that
			# carries a receipt — the cluster apply, seeded before the BYO-IaC one. Deterministic,
			# and a single job for both artifacts.
			receipt_job="$(printf '%s' "$deploy_rows" | jq -r '[.[] | select(.has_receipt)][0].id // empty')"
		fi
	fi

	if [ -n "$receipt_job" ] && ! printf '%s' "$receipt_job" | grep -qE '^[0-9a-fA-F-]{36}$'; then
		echo "::warning::capture-proof: the selected DEPLOY id '$receipt_job' is not a uuid — no receipt is pulled."
		receipt_job=""
	fi

	if [ -n "$receipt_job" ]; then
		psql "$ALETHIA_DATABASE_URL" -tAc \
			"SELECT COALESCE(execution_metadata->'verify_receipt','null') FROM public.jobs WHERE id='$receipt_job'" \
			2>/dev/null | scrub_stream >"$out/receipt.json" || true
		psql "$ALETHIA_DATABASE_URL" -tAc \
			"SELECT COALESCE(execution_metadata->'verify_result','null') FROM public.jobs WHERE id='$receipt_job'" \
			2>/dev/null | scrub_stream >"$out/verify-result.json" || true
	elif [ ! -f "$out/receipt.note" ]; then
		echo "::warning::capture-proof: no DEPLOY job in the control-plane DB carries a verify_receipt — this bundle ships no receipt.json or verify-result.json."
	fi

	# Drop empty/null pulls so the bundle only carries real evidence — but SAY SO. VERDICT.txt's
	# receipt line is derived from the runner log, not from these files, so a silent drop leaves
	# a bundle asserting `signed=true` with nothing behind it and no signal anywhere.
	for f in receipt.json verify-result.json; do
		if [ -f "$out/$f" ] && { [ ! -s "$out/$f" ] || grep -qx 'null' "$out/$f"; }; then
			rm -f "$out/$f"
			echo "::warning::capture-proof: $f is empty/null for the selected DEPLOY job and was dropped — this bundle does not carry it."
		fi
	done
fi

# ── Day-2 soak summary (BYOC A0.3). The T2 test writes a machine-readable summary to
#    ALETHIA_E2E_SOAK_SUMMARY (counts + booleans + a numeric volume id — no secrets). Fold it
#    into the bundle (scrubbed, as a backstop) and surface a one-line soak verdict. Absent ⇒
#    the soak was disabled/never ran and the capture is unchanged. ──
soak_summary="${ALETHIA_E2E_SOAK_SUMMARY:-}"
soak_verdict=""
if [ -n "$soak_summary" ] && [ -f "$soak_summary" ]; then
	scrub_stream <"$soak_summary" >"$out/soak-summary.json" || true
	if command -v jq >/dev/null 2>&1 && [ -f "$out/soak-summary.json" ]; then
		soak_verdict="$(jq -r '.verdict // empty' "$out/soak-summary.json" 2>/dev/null || true)"
	fi
	[ -n "$soak_verdict" ] && echo "  · soak: $soak_verdict"
fi

# ── Post-apply idempotency re-plan (test/e2e/t2_idempotency.go). Addresses, kinds and attribute
#    paths only — no values. Folded in scrubbed, with its one-line verdict. Absent ⇒ off or skipped. ──
idem_summary="${ALETHIA_E2E_IDEMPOTENCY_SUMMARY:-}"
if [ -n "$idem_summary" ] && [ -f "$idem_summary" ]; then
	scrub_stream <"$idem_summary" >"$out/idempotency-summary.json" || true
	if command -v jq >/dev/null 2>&1 && [ -f "$out/idempotency-summary.json" ]; then
		idem_verdict="$(jq -r '.verdict // empty' "$out/idempotency-summary.json" 2>/dev/null || true)"
		[ -n "$idem_verdict" ] && echo "  · $idem_verdict"
	fi
fi

# ── Cross-account keyless secrets summary (#1268). The T2 layer writes verdicts + a digest to
#    ALETHIA_E2E_SECRETS_XACCT_SUMMARY — names, booleans and a SHA-256, never the canary value
#    (the whole point of comparing digests). Fold it in (scrubbed as a backstop) and surface a
#    one-line verdict. Absent ⇒ the scenario was disabled/blocked and the capture is unchanged. ──
xacct_summary="${ALETHIA_E2E_SECRETS_XACCT_SUMMARY:-}"
xacct_verdict=""
if [ -n "$xacct_summary" ] && [ -f "$xacct_summary" ]; then
	scrub_stream <"$xacct_summary" >"$out/secrets-xacct-summary.json" || true
	if command -v jq >/dev/null 2>&1 && [ -f "$out/secrets-xacct-summary.json" ]; then
		xacct_verdict="$(jq -r '.verdict // empty' "$out/secrets-xacct-summary.json" 2>/dev/null || true)"
	fi
	[ -n "$xacct_verdict" ] && echo "  · xacct-secrets: $xacct_verdict"
fi

# ── Day-2 access summary (P2-E). The T2 test writes its verdict to ALETHIA_E2E_DAY2_ACCESS_SUMMARY
#    (endpoint surfaced + kube reachable/authorized + node count — booleans and counts, no secrets).
#    It was written but never read (#1525): fold it into the bundle (scrubbed as a backstop) and
#    surface a one-line verdict, exactly like the soak. Absent ⇒ the scenario was disabled/never ran
#    and the capture is unchanged. ──
day2_access_summary="${ALETHIA_E2E_DAY2_ACCESS_SUMMARY:-}"
day2_access_verdict=""
if [ -n "$day2_access_summary" ] && [ -f "$day2_access_summary" ]; then
	scrub_stream <"$day2_access_summary" >"$out/day2-access-summary.json" || true
	if command -v jq >/dev/null 2>&1 && [ -f "$out/day2-access-summary.json" ]; then
		day2_access_verdict="$(jq -r '.verdict // empty' "$out/day2-access-summary.json" 2>/dev/null || true)"
	fi
	[ -n "$day2_access_verdict" ] && echo "  · day2-access: $day2_access_verdict"
fi

# ── Kubeconfig mint tiers (#5287). The T2 test writes its verdict to
#    ALETHIA_E2E_KUBECONFIG_MINT_SUMMARY: per tier, the mint's status, its expiry and where that was read
#    from, every API check's status code, and the endpoint's privacy. No credential is ever in it — the
#    Go writer refuses to write one and the T2 canary scans this bundle's sources — and it passes the
#    same scrub and grep-clean tripwire as every other file here. Absent ⇒ the capture is unchanged.
kubeconfig_mint_summary="${ALETHIA_E2E_KUBECONFIG_MINT_SUMMARY:-}"
kubeconfig_mint_verdict=""
if [ -n "$kubeconfig_mint_summary" ] && [ -f "$kubeconfig_mint_summary" ]; then
	scrub_stream <"$kubeconfig_mint_summary" >"$out/kubeconfig-mint-summary.json" || true
	if command -v jq >/dev/null 2>&1 && [ -f "$out/kubeconfig-mint-summary.json" ]; then
		kubeconfig_mint_verdict="$(jq -r '.verdict // empty' "$out/kubeconfig-mint-summary.json" 2>/dev/null || true)"
	fi
	[ -n "$kubeconfig_mint_verdict" ] && echo "  · kubeconfig-mint: $kubeconfig_mint_verdict"
fi

# ── Day-2 OFFER postures (#1440 classifier / #1495 harness). The T2 layer writes per-op
#    postures to ALETHIA_E2E_DAY2_OFFER_SUMMARY — resource addresses, booleans and counts,
#    never a secret. Fold it in (scrubbed as a backstop) and surface a one-line verdict.
#    Absent ⇒ the layer was disabled/never ran and the capture is unchanged. ──
day2_offer_summary="${ALETHIA_E2E_DAY2_OFFER_SUMMARY:-}"
day2_offer_verdict=""
if [ -n "$day2_offer_summary" ] && [ -f "$day2_offer_summary" ]; then
	scrub_stream <"$day2_offer_summary" >"$out/day2-offer-summary.json" || true
	if command -v jq >/dev/null 2>&1 && [ -f "$out/day2-offer-summary.json" ]; then
		day2_offer_verdict="$(jq -r '.verdict // empty' "$out/day2-offer-summary.json" 2>/dev/null || true)"
	fi
	[ -n "$day2_offer_verdict" ] && echo "  · day2-offer: $day2_offer_verdict"
fi

# ── Fabric enterprise-demo acceptance gate (#845). The T2 layer writes per-tier placement +
#    Kustomize-overlay convergence results, the Fabric's PUBLIC plan digest and the drift posture
#    to ALETHIA_E2E_FABRIC_DEMO_SUMMARY — names, booleans and counts, never a secret. Fold it in
#    (scrubbed as a backstop) and surface a one-line verdict, exactly like the layers above.
#    Absent ⇒ the gate was disabled/never ran and the capture is unchanged. ──
fabric_demo_summary="${ALETHIA_E2E_FABRIC_DEMO_SUMMARY:-}"
fabric_demo_verdict=""
if [ -n "$fabric_demo_summary" ] && [ -f "$fabric_demo_summary" ]; then
	scrub_stream <"$fabric_demo_summary" >"$out/fabric-demo-summary.json" || true
	if command -v jq >/dev/null 2>&1 && [ -f "$out/fabric-demo-summary.json" ]; then
		fabric_demo_verdict="$(jq -r '.verdict // empty' "$out/fabric-demo-summary.json" 2>/dev/null || true)"
	fi
	[ -n "$fabric_demo_verdict" ] && echo "  · fabric-demo: $fabric_demo_verdict"
fi

# ── ACM certificate gate (#1773). The T2 layer writes the certificate ARN, the domain, and the two
#    booleans that carry the whole claim — that NO hosted zone was created (so the certificate
#    really did validate against the pre-delegated zone) and that issuance completed. An ARN is a
#    public identifier, not a credential, and nothing else here is secret; scrubbed anyway as a
#    backstop. Absent ⇒ the gate was off or never reached and the capture is unchanged. ──
acm_cert_summary="${ALETHIA_E2E_ACM_CERT_SUMMARY:-}"
acm_cert_verdict=""
if [ -n "$acm_cert_summary" ] && [ -f "$acm_cert_summary" ]; then
	scrub_stream <"$acm_cert_summary" >"$out/acm-cert-summary.json" || true
	if command -v jq >/dev/null 2>&1 && [ -f "$out/acm-cert-summary.json" ]; then
		acm_cert_verdict="$(jq -r '.verdict // empty' "$out/acm-cert-summary.json" 2>/dev/null || true)"
	fi
	[ -n "$acm_cert_verdict" ] && echo "  · acm-cert: $acm_cert_verdict"
fi

# ── BRING-YOUR-OWN IaC continuous proof (#1765). The T2 leg writes the pinned commit it ran, the
#    negative gate result, the receipt digest over the CUSTOMER's plan, and the three postures
#    either side of an induced out-of-band change — names, booleans, counts and PUBLIC digests,
#    never a secret (the customer repo is public and the module holds nothing). Fold it in
#    (scrubbed as a backstop) and surface a one-line verdict. Absent ⇒ the leg was disabled or
#    never reached, and the capture is unchanged. ──
byo_iac_summary="${ALETHIA_E2E_BYO_IAC_SUMMARY:-}"
byo_iac_verdict=""
if [ -n "$byo_iac_summary" ] && [ -f "$byo_iac_summary" ]; then
	scrub_stream <"$byo_iac_summary" >"$out/byo-iac-summary.json" || true
	if command -v jq >/dev/null 2>&1 && [ -f "$out/byo-iac-summary.json" ]; then
		byo_iac_verdict="$(jq -r '.verdict // empty' "$out/byo-iac-summary.json" 2>/dev/null || true)"
	fi
	[ -n "$byo_iac_verdict" ] && echo "  · byo-iac: $byo_iac_verdict"
fi

# ── STARTER TEMPLATES (#4113). The T2 leg writes, per template, the commit its HEAD resolved to and,
#    per Application, the sync revision, sync/health and managed-resource count — plus, for the AI
#    template, the hourly price of every server the run provisioned. Names, public commits, counts
#    and prices; never a secret (the templates are public and no token is served on this
#    dimension). Folded in scrubbed as a backstop. Absent ⇒ the dimension was off and the capture is
#    unchanged. scripts/e2e/commit-proof.sh splits it into demos/proofs/templates/<template>/<stamp>/.
templates_summary="${ALETHIA_E2E_TEMPLATES_SUMMARY:-}"
templates_verdict=""
if [ -n "$templates_summary" ] && [ -f "$templates_summary" ]; then
	scrub_stream <"$templates_summary" >"$out/templates-summary.json" || true
	if command -v jq >/dev/null 2>&1 && [ -f "$out/templates-summary.json" ]; then
		templates_verdict="$(jq -r '"\(.verdict) — " + ([.templates[] | "\(.template)=\(.verdict)"] | join(" "))' "$out/templates-summary.json" 2>/dev/null || true)"
	fi
	[ -n "$templates_verdict" ] && echo "  · templates: $templates_verdict"
fi

# ── Keyless database auth summary (#1511). The T2 layer writes verdicts, the mechanism it wired
#    and the rotation dwell it actually held — booleans, names and a duration, never the canary
#    (compared as a digest inside the test) and never a token. Fold it in (scrubbed as a backstop)
#    and surface a one-line verdict. Absent ⇒ the scenario was disabled or the cell is an excluded
#    one, and the capture is unchanged. ──
keyless_summary="${ALETHIA_E2E_KEYLESS_DB_SUMMARY:-}"
keyless_verdict=""
if [ -n "$keyless_summary" ] && [ -f "$keyless_summary" ]; then
	scrub_stream <"$keyless_summary" >"$out/keyless-db-summary.json" || true
	if command -v jq >/dev/null 2>&1 && [ -f "$out/keyless-db-summary.json" ]; then
		keyless_verdict="$(jq -r '.verdict // empty' "$out/keyless-db-summary.json" 2>/dev/null || true)"
		# The dwell is surfaced beside the verdict on purpose: a PASS with a shortened dwell is a
		# weaker claim than a PASS with the full one, and the bundle must not let the two read alike.
		keyless_dwell="$(jq -r '.rotation_dwell_seconds // empty' "$out/keyless-db-summary.json" 2>/dev/null || true)"
	fi
	[ -n "$keyless_verdict" ] && echo "  · keyless-db: $keyless_verdict (rotation dwell ${keyless_dwell:-?}s)"
fi

# ── Cross-account keyless REGISTRY summary (#1047). The T2 layer writes it at
#    ALETHIA_E2E_XACCT_REGISTRY_SUMMARY — a registry host, an image reference and booleans, never a
#    pull token (that is minted in-cluster and never leaves it). It was WRITTEN on every nightly that
#    ran the layer and folded into NOTHING: the workflow never passed the path to this step, so the
#    bundle a rider night commits carried no registry verdict at all, and the per-gate record for
#    #1046 existed only on scripts/e2e/registry-e2e.sh's local path. Absent ⇒ unchanged. ──
registry_summary="${ALETHIA_E2E_XACCT_REGISTRY_SUMMARY:-}"
registry_verdict=""
if [ -n "$registry_summary" ] && [ -f "$registry_summary" ]; then
	scrub_stream <"$registry_summary" >"$out/xacct-registry-summary.json" || true
	if command -v jq >/dev/null 2>&1 && [ -f "$out/xacct-registry-summary.json" ]; then
		registry_verdict="$(jq -r '.verdict // empty' "$out/xacct-registry-summary.json" 2>/dev/null || true)"
	fi
	[ -n "$registry_verdict" ] && echo "  · xacct-registry: $registry_verdict"
fi

# ── ArgoCD convergence counts (#2688) — the ONE summary that changes what a bundle MEANS. ──
#
#    Every other summary above enriches a verdict. This one supplies the verdict's evidence.
#
#    The live probe further up runs after the tier's t.Cleanup has destroyed the cluster, so
#    `argocd_total`/`argocd_healthy_synced` were 0 on every nightly run — PASS and FAIL alike.
#    Measured on the tree before this change: every bundle from 2026-08-25 onward carried
#    `cluster_live_at_capture:false, nodes_ready:0, argocd_total:0, argocd_healthy_synced:0`,
#    with zero counter-examples. The only thing separating a proof from a failure was the
#    `outcome` string and the words "(T2-asserted)" — a claim, not a measurement.
#
#    AssertArgoAppsHealthy now writes its counts AT ASSERTION TIME, which is the only moment
#    they exist. They are authoritative here precisely because they are not re-derived: the
#    converged count is the assertion's own `len(expected) - len(losers)`, so the number in the
#    bundle cannot disagree with the pass/fail decision that produced it.
#
#    Absent ⇒ the fields stay NULL and say so. They are never defaulted to 0 — "measured, and it
#    was zero" and "never measured" are different facts, and collapsing them is the defect.
# The DIMENSION this bundle claims. Recorded because nothing downstream could otherwise tell an
# add-on sweep's bundle from a floor run's, and the two make very different claims out of the same
# fields — which is how a cell was promoted on `unmeasured` counts (#3281).
# `E2E_DIMENSION` is the name the workflow's one deriver (scripts/e2e/resolve-dimension.sh) exports;
# ALETHIA_E2E_DIMENSION is the explicit passthrough, so this does not rest on an inherited job env.
dimension="${ALETHIA_E2E_DIMENSION:-${E2E_DIMENSION:-}}"

argocd_summary="${ALETHIA_E2E_ARGOCD_SUMMARY:-}"
argo_expected=""
argo_converged=""
argo_assert_outcome=""
argo_assert_verdict=""
if [ -n "$argocd_summary" ] && [ -f "$argocd_summary" ]; then
	scrub_stream <"$argocd_summary" >"$out/argocd-summary.json" || true
	if command -v jq >/dev/null 2>&1 && [ -f "$out/argocd-summary.json" ]; then
		argo_expected="$(jq -r '.expected_total // empty' "$out/argocd-summary.json" 2>/dev/null || true)"
		argo_converged="$(jq -r '.healthy_synced // empty' "$out/argocd-summary.json" 2>/dev/null || true)"
		argo_assert_outcome="$(jq -r '.outcome // empty' "$out/argocd-summary.json" 2>/dev/null || true)"
		argo_assert_verdict="$(jq -r '.verdict // empty' "$out/argocd-summary.json" 2>/dev/null || true)"
	fi
	[ -n "$argo_assert_verdict" ] && echo "  · argocd: $argo_assert_verdict"
else
	# A SUCCESS with no assertion summary is the shape this change exists to make visible: the
	# run claims convergence and carries no number for it. Say so loudly rather than emitting 0.
	echo "capture-proof: WARNING — ALETHIA_E2E_ARGOCD_SUMMARY unset or unwritten; this bundle carries NO measured ArgoCD convergence counts and its verdict rests on the T2 exit code alone" >&2
	# The warning alone is what let #3281 through: it was printed on every run and nothing was
	# required to act on it. Name the consequence for the dimension actually being captured, so an
	# operator reading the log knows whether this bundle can promote a cell at all.
	case " addons maxconfig full gitops " in
		*" ${dimension:-} "*)
			echo "capture-proof: this is a '${dimension}' run, whose CLAIM is the ArgoCD convergence — demos/proofs/check-proof-integrity.sh will REFUSE to promote this bundle" >&2 ;;
	esac
fi

# ── Wall-clock. ──
duration_s=""
if [ -n "$start_epoch" ]; then
	duration_s="$(($(date -u +%s) - start_epoch))"
fi
git_sha="$(git -C "$root" rev-parse --short HEAD 2>/dev/null || echo unknown)"

# ── The verdict. On SUCCESS the T2 test exits 0 ONLY if it asserted the WHOLE chain
#    (real apply → a Ready node → every expected ArgoCD Application Healthy+Synced) before
#    tearing down — so `outcome==success` is itself the authoritative proof of the chain,
#    even though the cluster is usually gone by capture time. On FAILURE we report the stage
#    the spine died at. Kept terse for the step summary; the JSON carries the detail.
#
#    THREE SOURCES, IN DESCENDING STRENGTH (#2688), and the wording must make the difference
#    legible rather than uniform — a reader who cannot tell a counted claim from an uncounted
#    one is reading the shape that let 0/0 pass as evidence:
#      1. LIVE counts   — the cluster was still up at capture (a local run, or a failure that
#                         skipped teardown). Strongest, and rarest on the nightly.
#      2. ASSERTED      — the counts AssertArgoAppsHealthy recorded at the moment it asserted.
#                         This is the normal nightly path now, and it is a real measurement.
#      3. UNMEASURED    — neither. The exit code still proves the chain (the tier cannot exit 0
#                         without asserting it), but no number backs it, and the verdict says so
#                         out loud instead of quietly reading like case 2. ──
if [ "$outcome" = "success" ]; then
	if [ "$cluster_live" = true ]; then
		argocd_verdict="Healthy+Synced (${argocd_ok}/${argocd_total} live)"
		ready_verdict="${nodes_ready} node(s) Ready"
	elif [ -n "$argo_converged" ] && [ -n "$argo_expected" ]; then
		argocd_verdict="Healthy+Synced (${argo_converged}/${argo_expected} asserted)"
		ready_verdict="node Ready (T2-asserted)"
	else
		argocd_verdict="Healthy+Synced (T2-asserted, UNMEASURED)"
		ready_verdict="node Ready (T2-asserted)"
	fi
	verdict="✅ apply(${resources_added:-?} added)→${ready_verdict}→ArgoCD ${argocd_verdict}→destroyed(${resources_destroyed:-?})"
	verdict_icon="✅"
else
	argocd_verdict="not reached"
	verdict="❌ FAILED at stage '${deploy_stage}' (outcome=${outcome})"
	verdict_icon="❌"
fi
verdict_line="${provider}: ${verdict}"

# ── Structured proof (jq if present for safe quoting; a template fallback otherwise). ──
if command -v jq >/dev/null 2>&1; then
	jq -n \
		--arg provider "$provider" --arg region "$region" --arg cluster "$cluster" \
		--arg dimension "$dimension" \
		--arg run_tag "$run_tag" --arg outcome "$outcome" --arg stage "$deploy_stage" \
		--arg git_sha "$git_sha" --arg stamp "$stamp" \
		--arg receipt_plan_sha "$receipt_plan_sha" \
		--argjson resources_added "${resources_added:-null}" \
		--argjson resources_destroyed "${resources_destroyed:-null}" \
		--argjson nodes_ready "${nodes_ready:-null}" \
		--argjson argocd_total "${argocd_total:-null}" \
		--argjson argocd_healthy_synced "${argocd_ok:-null}" \
		--argjson argocd_expected_total "${argo_expected:-null}" \
		--argjson argocd_healthy_synced_asserted "${argo_converged:-null}" \
		--arg argocd_assert_outcome "${argo_assert_outcome:-unmeasured}" \
		--arg argocd_verdict "$argocd_verdict" \
		--argjson cluster_live "$cluster_live" \
		--argjson receipt_signed "$receipt_signed" --argjson destroyed "$destroyed" \
		--argjson duration_s "${duration_s:-null}" \
		--arg verdict "$verdict_line" \
		'{provider:$provider, region:$region, cluster:$cluster, run_tag:$run_tag,
		  dimension:(if $dimension == "" then null else $dimension end),
		  outcome:$outcome, deploy_stage:$stage, git_sha:$git_sha, captured_at:$stamp,
		  resources_added:$resources_added, resources_destroyed:$resources_destroyed,
		  cluster_live_at_capture:$cluster_live, nodes_ready:$nodes_ready,
		  argocd_total:$argocd_total, argocd_healthy_synced:$argocd_healthy_synced,
		  argocd_expected_total:$argocd_expected_total,
		  argocd_healthy_synced_asserted:$argocd_healthy_synced_asserted,
		  argocd_assert_outcome:$argocd_assert_outcome,
		  argocd_verdict:$argocd_verdict,
		  receipt_signed:$receipt_signed, receipt_plan_sha256:$receipt_plan_sha,
		  destroyed:$destroyed, duration_seconds:$duration_s, verdict:$verdict}' \
		>"$out/provision-summary.json"
else
	cat >"$out/provision-summary.json" <<EOF
{
  "provider": "$provider", "region": "$region", "cluster": "$cluster",
  "dimension": $([ -n "$dimension" ] && printf '"%s"' "$dimension" || printf 'null'),
  "run_tag": "$run_tag", "outcome": "$outcome", "deploy_stage": "$deploy_stage",
  "git_sha": "$git_sha", "captured_at": "$stamp",
  "resources_added": ${resources_added:-null}, "resources_destroyed": ${resources_destroyed:-null},
  "cluster_live_at_capture": $cluster_live,
  "nodes_ready": ${nodes_ready:-null}, "argocd_total": ${argocd_total:-null},
  "argocd_healthy_synced": ${argocd_ok:-null},
  "argocd_expected_total": ${argo_expected:-null},
  "argocd_healthy_synced_asserted": ${argo_converged:-null},
  "argocd_assert_outcome": "${argo_assert_outcome:-unmeasured}",
  "argocd_verdict": "$argocd_verdict",
  "receipt_signed": $receipt_signed, "receipt_plan_sha256": "$receipt_plan_sha",
  "destroyed": $destroyed, "duration_seconds": ${duration_s:-null},
  "verdict": "$verdict_line"
}
EOF
fi

# Every LABEL below is read by assert_grep_clean like any other `key: value` line, and none of these
# lines goes through scrub_stream. A label containing a denylisted token (kubeconfig, token, password,
# …) is therefore "a denylisted key carrying a plaintext value", and the capture deletes the bundle.
# #5334 shipped `kubeconfig-mint:` here and every bundle that reached capture was withheld, including
# the `n/a` ones, until it was renamed `kubeaccess-mint:` (the Go package that mints). The self-test
# runs the tripwire over its own bundles (check 10b) so a colliding label fails on every PR.
cat >"$out/VERDICT.txt" <<EOF
$verdict_line
dimension: ${dimension:-unrecorded}
cluster:   $cluster ($region)
run:       $run_tag @ $git_sha
receipt:   signed=$receipt_signed sha256=${receipt_plan_sha:-n/a}
teardown:  destroyed=$destroyed (${resources_destroyed:-?} resources)
duration:  ${duration_s:-?}s
soak:      ${soak_verdict:-n/a (A0.3 soak off or not reached)}
day2-access: ${day2_access_verdict:-n/a (P2-E day-2 access off or not reached)}
kubeaccess-mint: ${kubeconfig_mint_verdict:-n/a (#5287 kubeconfig mint tiers off or not reached)}
day2offer: ${day2_offer_verdict:-n/a (day-2 offer postures off or not reached)}
fabric-demo: ${fabric_demo_verdict:-n/a (#845 Fabric placement gate off or not reached)}
acm-cert: ${acm_cert_verdict:-n/a (#1773 ACM certificate gate off or not reached)}
byo-iac:   ${byo_iac_verdict:-n/a (#1765 BYO-IaC continuous proof off or not reached)}
templates: ${templates_verdict:-n/a (#4113 starter templates off or not reached)}
xacct:     ${xacct_verdict:-n/a (#1268 cross-account secrets off or not reached)}
keyless-db: ${keyless_verdict:-n/a (#1511 keyless DB auth off or not reached)}
xacct-registry: ${registry_verdict:-n/a (#1047 cross-account registry off or not reached)}
argocd:    ${argo_assert_verdict:-UNMEASURED (#2688 — no assertion summary; this bundle carries no ArgoCD counts)}
EOF

# ── FAIL-CLOSED tripwire: the finished bundle MUST be grep-clean. A surviving secret makes
#    this exit non-zero → the step goes RED.
#
#    DELETING the bundle is what makes "not uploading" true (#1937). The workflow's
#    `Upload proof artifact` step was `if: always()` and uploaded `demos/proofs/<provider>/`
#    whatever happened here — so exiting non-zero while leaving the bundle on disk published
#    the exact bundle that had just failed its own secret tripwire, on a PUBLIC repo, with the
#    job showing `Capture proof: failure` → `Upload proof artifact: success`. That is #1854's
#    shape on the sibling path: scrub-runner-log.sh was taught to `rm -f` its output before
#    failing, and this path was not.
#
#    The workflow has since been narrowed (#4723): `Resolve this run's proof bundle` runs only
#    where THIS step succeeded, the upload rides on that step's outcome, and it now names one
#    resolved bundle rather than the provider directory. So the workflow refuses an aborted capture
#    on its own. THE DELETE STAYS, and not out of caution: the guarantee this script makes is about
#    DISK — the marker it writes below says every captured file was deleted rather than uploaded,
#    and that sentence is this file's to keep true. A fail-closed promise whose only enforcement
#    lives in a condition in another file is one edit away from being false, and the edit would not
#    look like it touched secret handling. Do not remove it on the strength of the workflow's gate.
#
#    Only THIS capture's directory goes. The provider dir also holds committed historical
#    proofs, which are already scrubbed and are not ours to delete. The marker left behind says
#    a capture happened and was withheld, so an empty slot cannot be misread as "nothing ran". ──
if ! assert_grep_clean "$out"; then
	# Never let a computed path reach `rm -rf` unchecked: refuse anything that is not this
	# capture's own timestamped directory under the proofs tree.
	case "$out" in
	"$root/demos/proofs/$provider/$stamp")
		[ -n "$provider" ] && [ -n "$stamp" ] && rm -rf "$out"
		;;
	*)
		echo "::error::proof capture: refusing to delete an unexpected output path ($out) — remove it by hand." >&2
		exit 1
		;;
	esac
	mkdir -p "$out"
	cat >"$out/CAPTURE-ABORTED.txt" <<EOF
proof capture ABORTED for ${provider} at ${stamp}.

The finished bundle failed the secret grep-clean tripwire, so every captured file was
DELETED rather than uploaded. Nothing from this capture was published.

The workflow log for this step names the offending key (value withheld). Fix that, then
re-run — do not weaken the tripwire to get the artifact back.
EOF
	echo "::error::proof capture ABORTED — the bundle failed the secret grep-clean tripwire. Captured files deleted; not uploading." >&2
	exit 1
fi
echo "✓ proof bundle scrubbed + grep-clean: $out"

# ── Per-provider verdict → the workflow step summary (or stdout when run locally). ──
{
	echo "### T2 real-cloud proof — \`${provider}\` ${verdict_icon}"
	echo
	echo "**${verdict_line}**"
	echo
	echo "| field | value |"
	echo "|---|---|"
	echo "| cluster | \`${cluster}\` (${region}) |"
	echo "| outcome | ${outcome} |"
	echo "| deploy stage | ${deploy_stage} |"
	echo "| resources added | ${resources_added:-n/a} |"
	echo "| cluster live at capture | ${cluster_live} |"
	echo "| ArgoCD | ${argocd_verdict} |"
	echo "| signed receipt | ${receipt_signed} (sha256 \`${receipt_plan_sha:-n/a}\`) |"
	echo "| teardown | destroyed=${destroyed} (${resources_destroyed:-n/a} resources) |"
	echo "| duration | ${duration_s:-n/a}s |"
	echo "| day-2 soak (A0.3) | ${soak_verdict:-n/a} |"
	echo "| day-2 access (P2-E) | ${day2_access_verdict:-n/a} |"
	echo "| kubeconfig mint tiers (#5287) | ${kubeconfig_mint_verdict:-n/a} |"
	echo "| day-2 offer postures | ${day2_offer_verdict:-n/a} |"
	echo "| fabric placements (#845) | ${fabric_demo_verdict:-n/a} |"
	echo "| xacct secrets (#1268) | ${xacct_verdict:-n/a} |"
	echo "| keyless DB (#1511) | ${keyless_verdict:-n/a} (rotation dwell ${keyless_dwell:-?}s) |"
	echo "| xacct registry (#1047) | ${registry_verdict:-n/a} |"
	echo "| starter templates (#4113) | ${templates_verdict:-n/a} |"
	echo "| commit | \`${git_sha}\` |"
	echo
} >>"${GITHUB_STEP_SUMMARY:-/dev/stdout}"

echo "✓ captured $out — verdict: $verdict_line"
