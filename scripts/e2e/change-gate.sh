#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# change-gate.sh — should the SCHEDULED e2e nightly buy a real cloud for this provider tonight?
#
# Founder ruling 2026-12-22: a cloud's real run happens only when the code under test changed a path
# that can affect THAT cloud since the last green run on it, plus one weekly canary per cloud. A
# nightly that re-proves byte-identical provisioning code on an unchanged cloud buys nothing but
# the bill. Manual dispatch is not gated (the workflow calls this on `schedule` only).
#
# THE DECISION, per provider (`--decide`), in order; every lookup failure falls toward RUNNING:
#   1. no unexpired green marker on record                          → run  (nothing to compare with)
#   2. the newest green marker is older than CANARY_HOURS (156 h)   → run  (the weekly canary: the
#      cloud itself changes under unchanged code — APIs, images, quotas, regions)
#   3. the green sha cannot be fetched                              → run
#   4. `git diff --name-only <green sha> HEAD` names a file that
#      affects this provider (`--affects`, below)                   → run, listing the paths
#   5. otherwise                                                    → skip, CARRYING the green: the
#      code under test is identical, on every path that can reach this cloud, to a commit proven
#      green on it within the canary window.
#
# WHERE "LAST GREEN" LIVES, AND WHY THERE. A workflow ARTIFACT named `e2e-green-<provider>`, uploaded
# by the provision job's last step only when the whole job succeeded on a provisioning dimension.
# The artifact list API returns, for each artifact, the `workflow_run.head_sha` that produced it, so
# the marker carries its own sha with no download and nobody can type a wrong one. Chosen over:
#   · a git ref/tag (`e2e-green/<cloud>`): it needs `contents: write` in the workflow that holds five
#     clouds' credentials, a force-moved tag, and it would land in a public repo's tag list;
#   · a repository variable: GITHUB_TOKEN cannot write one, so it would need a stored App/PAT;
#   · the jobs API's "last successful Provision job": a gate-off and a change-gate skip are also
#     `success`, so success does not mean "provisioned".
# An artifact expires (retention 30 days), which is the SAFE direction: an expired marker means
# rule 1, and the canary refreshes it at least weekly while the cloud is green. Green runs from a
# DISPATCH (dev) count too: the comparison is content, not branch — main's tree equal on every
# relevant path to a dev commit proven green is the same code.
#
# Usage:
#   change-gate.sh --affects <provider> < changed-paths      exit 0 when any path affects it
#   change-gate.sh --decide <provider...>                    one JSON object, {provider: {run, reason,
#                                                            green_sha, green_run_id}}, on stdout
#   change-gate.sh --self-test
# Env for --decide: REPO (owner/name), GH_TOKEN (actions: read), HEAD_SHA (default HEAD),
#   NOW_EPOCH (default now), CANARY_HOURS (default 156).
set -uo pipefail

CLOUDS="hetzner aws gcp azure alibaba"
CANARY_HOURS="${CANARY_HOURS:-156}"

# The paths that can change what a real nightly run does. A path under one of these prefixes that
# names no cloud affects EVERY cloud; one that names a cloud (a path word: hetzner/hcloud*, aws, gcp,
# azure, alibaba/aliyun) affects that cloud only. Documentation (`*.md`) never does. A Go test file
# outside test/e2e does not reach the run (test/e2e IS the harness, so its tests do).
RELEVANT_PREFIXES="
.github/workflows/e2e-nightly.yml
test/e2e/
scripts/e2e/
demos/proofs/
apps/runner/
packages/core/
infra/templates/
infra/connector/
infra/connector-assets/
infra/e2e-issuer/
apps/console/public/connector-terraform/
apps/cli/internal/connector/
apps/console/lib/db/migrations/
apps/console/lib/db/programmables.sql
apps/console/scripts/migrate.mjs
go.work
go.work.sum
"
# The per-cloud trust stacks the nightly federates through: infra/<cloud>-e2e/, infra/<cloud>-secrets-e2e/.
RELEVANT_RE='^infra/[a-z]+(-secrets)?-e2e/'

# path_clouds <path> — the clouds a path names, space-separated; empty when it names none.
path_clouds() {
	local p="$1" w out=""
	for w in $(printf '%s' "$p" | tr '/_.-' '    '); do
		case "$w" in
		hetzner | hcloud*) out="$out hetzner" ;;
		aws) out="$out aws" ;;
		gcp) out="$out gcp" ;;
		azure) out="$out azure" ;;
		alibaba | aliyun) out="$out alibaba" ;;
		esac
	done
	printf '%s' "$out"
}

# relevant <path> — does this path reach a real nightly run at all?
relevant() {
	local p="$1" pre
	case "$p" in *.md) return 1 ;; esac
	case "$p" in test/e2e/*) ;; *_test.go) return 1 ;; esac
	[[ "$p" =~ $RELEVANT_RE ]] && return 0
	for pre in $RELEVANT_PREFIXES; do
		case "$pre" in
		*/) case "$p" in "$pre"*) return 0 ;; esac ;;
		*) [ "$p" = "$pre" ] && return 0 ;;
		esac
	done
	return 1
}

# affects <provider> — reads paths on stdin; prints the ones that affect <provider>; exit 0 if any.
affects() {
	local prov="$1" p cl hit=1
	while IFS= read -r p; do
		[ -n "$p" ] || continue
		relevant "$p" || continue
		cl="$(path_clouds "$p")"
		if [ -z "$cl" ] || [[ " $cl " == *" $prov "* ]]; then
			printf '%s\n' "$p"
			hit=0
		fi
	done
	return "$hit"
}

# iso_epoch <ISO-8601 UTC> — seconds since the epoch (GNU date on the runner, BSD date on a Mac).
iso_epoch() {
	date -u -d "$1" +%s 2>/dev/null || date -u -j -f '%Y-%m-%dT%H:%M:%SZ' "$1" +%s 2>/dev/null
}

# decide_one <provider> — prints one JSON object for it.
decide_one() {
	local p="$1" art sha rid created age_h changed n
	emit() { jq -cn --arg p "$p" --argjson run "$1" --arg reason "$2" --arg sha "${3:-}" --arg rid "${4:-}" \
		'{($p): {run: $run, reason: $reason, green_sha: $sha, green_run_id: $rid}}'; }
	if ! art="$(gh api "repos/${REPO}/actions/artifacts?name=e2e-green-${p}&per_page=20" \
		--jq '[.artifacts[] | select(.expired | not)] | sort_by(.created_at) | last // empty | [.workflow_run.head_sha, (.workflow_run.id | tostring), .created_at] | @tsv' 2>/dev/null)"; then
		emit true "the green-marker lookup failed, so the run is not skipped"
		return
	fi
	if [ -z "$art" ]; then
		emit true "no unexpired green run on record for ${p}"
		return
	fi
	IFS=$'\t' read -r sha rid created <<<"$art"
	case "$sha" in "" | *[!0-9a-f]*)
		emit true "the green marker carries no commit sha"
		return
		;;
	esac
	created="$(iso_epoch "$created")"
	if [ -z "$created" ]; then
		emit true "the green marker's date could not be read" "$sha" "$rid"
		return
	fi
	age_h=$(((${NOW_EPOCH:-$(date -u +%s)} - created) / 3600))
	if [ "$age_h" -ge "$CANARY_HOURS" ]; then
		emit true "weekly canary: the last green run on ${p} (${rid}) is ${age_h} h old" "$sha" "$rid"
		return
	fi
	if ! git cat-file -e "${sha}^{commit}" 2>/dev/null && ! git fetch -q --no-tags --depth=1 origin "$sha" 2>/dev/null; then
		emit true "the green commit ${sha:0:12} could not be fetched to compare" "$sha" "$rid"
		return
	fi
	if ! changed="$(git diff --name-only "$sha" "${HEAD_SHA:-HEAD}" 2>/dev/null)"; then
		emit true "the diff against the green commit ${sha:0:12} failed" "$sha" "$rid"
		return
	fi
	changed="$(printf '%s\n' "$changed" | affects "$p")"
	if [ -n "$changed" ]; then
		n="$(printf '%s\n' "$changed" | wc -l | tr -d ' ')"
		emit true "${n} path(s) affecting ${p} changed since green run ${rid} (${sha:0:12}): $(printf '%s\n' "$changed" | head -5 | paste -sd ' ' -)$([ "$n" -gt 5 ] && echo ' …')" "$sha" "$rid"
		return
	fi
	emit false "nothing that affects ${p} changed since green run ${rid} (${sha:0:12}, ${age_h} h ago); the weekly canary runs it within $((CANARY_HOURS - age_h)) h" "$sha" "$rid"
}

decide() {
	local p out='{}'
	[ -n "${REPO:-}" ] || {
		echo "change-gate: REPO is not set" >&2
		return 2
	}
	for p in "$@"; do
		out="$(jq -cn --argjson a "$out" --argjson b "$(decide_one "$p")" '$a + $b')"
	done
	printf '%s\n' "$out"
}

self_test() {
	local pass=0 fail=0 tmp
	_a() { if [ "$1" = "$2" ]; then pass=$((pass + 1)); else
		fail=$((fail + 1))
		echo "  ✗ $3 — want [$1] got [$2]"
	fi; }
	_aff() { printf '%s\n' "$2" | affects "$1" >/dev/null && echo yes || echo no; }
	# a cloud's own template reaches that cloud only
	_a yes "$(_aff hetzner infra/templates/project/hetzner/servers.tf)" "a hetzner template change runs hetzner"
	_a no "$(_aff aws infra/templates/project/hetzner/servers.tf)" "a hetzner template change does not run aws"
	_a yes "$(_aff azure infra/templates/project/azure/main.tf)" "an azure template change runs azure"
	_a no "$(_aff gcp infra/templates/project/azure/main.tf)" "an azure template change does not run gcp"
	# cloud-scoped code by file name
	_a yes "$(_aff aws packages/core/cloud/aws_provider.go)" "aws provider code runs aws"
	_a no "$(_aff azure packages/core/cloud/aws_provider.go)" "aws provider code does not run azure"
	_a yes "$(_aff hetzner packages/core/hcloudcost/prices.go)" "hcloudcost is hetzner's"
	_a no "$(_aff aws packages/core/hcloudcost/prices.go)" "hcloudcost is not aws's"
	_a yes "$(_aff alibaba packages/core/cloud/alibaba_sign.go)" "alibaba code runs alibaba"
	_a yes "$(_aff aws infra/templates/argocd/aws-load-balancer-controller.yaml)" "an aws-only add-on runs aws"
	_a no "$(_aff hetzner infra/templates/argocd/aws-load-balancer-controller.yaml)" "an aws-only add-on does not run hetzner"
	_a yes "$(_aff gcp test/e2e/fixtures/cluster_json.heavy.gcp.json)" "a gcp fixture runs gcp"
	_a no "$(_aff aws test/e2e/fixtures/cluster_json.heavy.gcp.json)" "a gcp fixture does not run aws"
	_a yes "$(_aff azure apps/runner/Dockerfile.azure)" "the azure runner image runs azure"
	_a no "$(_aff hetzner apps/runner/Dockerfile.azure)" "the azure runner image does not run hetzner"
	_a yes "$(_aff azure apps/console/public/connector-terraform/azure.tf)" "the azure connector runs azure"
	_a yes "$(_aff aws apps/cli/internal/connector/aws-setup.sh)" "the aws connector setup runs aws"
	_a yes "$(_aff gcp infra/gcp-e2e/main.tf)" "the gcp e2e trust stack runs gcp"
	_a yes "$(_aff azure infra/azure-secrets-e2e/main.tf)" "the azure secrets trust stack runs azure"
	_a no "$(_aff aws infra/azure-secrets-e2e/main.tf)" "the azure secrets trust stack does not run aws"
	# shared paths reach every cloud
	local c
	for c in $CLOUDS; do
		_a yes "$(_aff "$c" apps/runner/internal/agent/runner.go)" "runner code runs $c"
		_a yes "$(_aff "$c" packages/core/provisioner/stage.go)" "provisioner code runs $c"
		_a yes "$(_aff "$c" infra/templates/argocd/addon-apps.yaml)" "the add-on app-of-apps runs $c"
		_a yes "$(_aff "$c" .github/workflows/e2e-nightly.yml)" "the nightly workflow runs $c"
		_a yes "$(_aff "$c" scripts/e2e/nightly-rollup.sh)" "the e2e scripts run $c"
		_a yes "$(_aff "$c" test/e2e/maxconfig_pure_test.go)" "the e2e harness's own tests run $c"
		_a yes "$(_aff "$c" apps/console/lib/db/migrations/0001_x.sql)" "a control-plane migration runs $c"
		_a yes "$(_aff "$c" go.work)" "the go workspace runs $c"
	done
	# and nothing else does
	for c in $CLOUDS; do
		_a no "$(_aff "$c" apps/console/app/page.tsx)" "console UI does not run $c"
		_a no "$(_aff "$c" packages/core/provisioner/README.md)" "documentation does not run $c"
		_a no "$(_aff "$c" packages/core/provisioner/stage_test.go)" "a unit test outside test/e2e does not run $c"
		_a no "$(_aff "$c" apps/docs/content/aws.mdx)" "docs content does not run $c"
		_a no "$(_aff "$c" .github/workflows/ci.yml)" "another workflow does not run $c"
	done
	# --affects lists only the affecting paths, and fails when there are none
	_a "infra/templates/project/aws/main.tf
apps/runner/cmd/main.go" "$(printf 'infra/templates/project/aws/main.tf\ninfra/templates/project/gcp/main.tf\napps/runner/cmd/main.go\nREADME.md\n' | affects aws)" "--affects prints exactly the aws-affecting paths"
	printf 'apps/console/app/page.tsx\n' | affects aws >/dev/null
	_a 1 "$?" "--affects exits 1 when nothing affects the cloud"

	# --decide, against a stub gh and a throwaway repo: the four ways to run and the one to skip
	tmp="$(mktemp -d)"
	(
		set -e
		cd "$tmp"
		git init -q repo
		cd repo
		git config user.email t@example.invalid
		git config user.name t
		mkdir -p infra/templates/project/aws infra/templates/project/gcp apps/console/app
		echo a >infra/templates/project/aws/main.tf
		echo g >infra/templates/project/gcp/main.tf
		git add -A
		git commit -qm base
		git rev-parse HEAD >../green.sha
		echo a2 >infra/templates/project/aws/main.tf
		echo ui >apps/console/app/page.tsx
		git add -A
		git commit -qm change
	) || { echo "  ✗ could not build the fixture repo"; return 1; }
	local green now created stub
	green="$(cat "$tmp/green.sha")"
	now=1800000000
	created="$(date -u -d "@$((now - 3600))" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$((now - 3600))" +%Y-%m-%dT%H:%M:%SZ)"
	stub="$tmp/stub"
	mkdir -p "$stub"
	cat >"$stub/gh" <<STUB
#!/usr/bin/env bash
case "\$*" in
*e2e-green-aws*|*e2e-green-gcp*) printf '%s\t%s\t%s\n' "$green" 4242 "$created" ;;
*e2e-green-azure*) exit 0 ;;
*e2e-green-hetzner*) printf '%s\t%s\t%s\n' "$green" 4243 "2001-01-01T00:00:00Z" ;;
*) exit 1 ;;
esac
STUB
	chmod +x "$stub/gh"
	local out
	out="$(cd "$tmp/repo" && PATH="$stub:$PATH" REPO=o/r NOW_EPOCH=$now bash "$SELF" --decide aws gcp azure hetzner alibaba)"
	_a true "$(printf '%s' "$out" | jq -r '.aws.run')" "aws: its template changed since green → run"
	_a 1 "$(printf '%s' "$out" | jq -r '.aws.reason | test("infra/templates/project/aws/main.tf") | if . then 1 else 0 end')" "aws: the reason names the changed path"
	_a false "$(printf '%s' "$out" | jq -r '.gcp.run')" "gcp: only aws and console paths changed → skip, carrying the green"
	_a "$green" "$(printf '%s' "$out" | jq -r '.gcp.green_sha')" "gcp: the skip names the green commit it carries"
	_a 4242 "$(printf '%s' "$out" | jq -r '.gcp.green_run_id')" "gcp: and the green run"
	_a true "$(printf '%s' "$out" | jq -r '.azure.run')" "azure: no green on record → run"
	_a true "$(printf '%s' "$out" | jq -r '.hetzner.run')" "hetzner: last green older than the canary window → run"
	_a 1 "$(printf '%s' "$out" | jq -r '.hetzner.reason | test("weekly canary") | if . then 1 else 0 end')" "hetzner: the reason says canary"
	_a true "$(printf '%s' "$out" | jq -r '.alibaba.run')" "alibaba: a failed lookup → run, never skip"
	rm -rf "$tmp"

	echo "change-gate self-test: $pass passed, $fail failed"
	[ "$fail" -eq 0 ]
}

SELF="${BASH_SOURCE[0]}"
case "$SELF" in /*) ;; *) SELF="$PWD/$SELF" ;; esac

case "${1:-}" in
--affects)
	[ -n "${2:-}" ] || {
		echo "usage: change-gate.sh --affects <provider> < paths" >&2
		exit 2
	}
	affects "$2"
	;;
--decide)
	shift
	decide "$@"
	;;
--self-test) self_test ;;
*)
	echo "usage: change-gate.sh --affects <provider> | --decide <provider...> | --self-test" >&2
	exit 2
	;;
esac
