#!/usr/bin/env bash
# PreToolUse(Bash) guard: agents spend money only inside a budget the maintainer set.
#
# The maintainer delegated everything except two things: spend beyond a budget (this file) and
# irreversible deletion (.claude/hooks/guard-destroy.sh). The envelope is EUR 80 per ROLLING 7
# days, across every instance on this machine. It is a constant below, with NO env-var override:
# escape hatches are the maintainer's, and raising the budget is a reviewed PR.
#
# THE LEDGER: ~/.alethia/spend-ledger.jsonl — outside the repo, so it survives worktrees and
# every instance shares it. One JSON line per charge. `pnpm spend:status` prints the window.
#
# A charge is taken at PreToolUse, BEFORE the command runs, and is never refunded: not when the
# command fails (a failed `env:box` may still have created a server), and not when it NEVER RUNS
# at all — a sibling hook refused it, or the user declined the permission prompt. Over-counting is
# the conservative direction. A refusal exits 2 and names the action, its price, the rolling total
# and the budget.
#
# ONE CHARGE PER TOOL CALL, HOWEVER MANY COPIES OF THIS GUARD ARE REGISTERED. While the public
# repo's in-tree .claude/hooks/guard-spend.sh and the private harness's hooks/guard-spend.sh are
# BOTH registered (settings.json + settings.local.json), Claude Code runs both — in parallel — on
# the same payload, and before this rule every priced action was charged twice (two `env:box`
# runs read EUR 4, not 2). Each ledger line now carries the hook input's `tool_use_id`, and a
# charge whose tool_use_id is already in the ledger is NOT appended again (the check runs under
# the ledger lock, before the budget check, so the second copy neither double-charges nor refuses
# a call the first copy already admitted). That relies on the mkdir lock serialising the two copies,
# which it does on macOS; where it does not (measured on a Linux CI runner), both copies append
# and both fail the read-back — refused and over-charged, never under-charged. The id is the only
# dedupe key, deliberately: it is unique per tool call, so two GENUINE calls of the same command — parallel calls in one message,
# a retry after a declined prompt — have different ids and are each charged. A payload with no
# usable id (an older client, Codex, a malformed value) is NOT deduplicated, so the failure mode of
# this rule is a double charge, never a missing one. A command+session+time-window key was
# rejected because its failure mode is the opposite: it silently drops a real second call.
#
# THE LEDGER FAILS CLOSED FOR A CHARGE. A priced command is refused when the ledger directory
# cannot be written, the ledger exists but cannot be read or written, a line in it does not parse,
# the append fails (a full disk), or the appended charge does not read back. "charged" is printed
# only after the read-back. A command with no price never opens the ledger.
#
# CRASH DIRECTION IS FAIL-OPEN, deliberately: a crash (exit other than 0/2) is an allow, because no
# hook sets `onFailure: "block"` and a guard bug must never brick every Bash call. Every refusal
# here is an explicit exit 2. The one input it cannot work without is jq: with no jq the command
# cannot be read, so any payload that MENTIONS a priced or refused action is refused (R-NOJQ)
# rather than allowed blind.
#
# ── THE PRICE TABLE (cents; each line says where the number comes from) ─────────────────────────
#   C-BOX        100   `pnpm env:box` — PER BRING-UP, not per hour. A cpx42 sandbox at EUR 0.1114/h
#                      (the private harness's infra/sandbox, CLAUDE.md §3); the env:timer LaunchAgent
#                      reaps it after 90 idle minutes, so one bring-up is a working session and EUR 1 buys ~9 box-hours. A
#                      box kept busy longer is under-charged and a no-op `env:box` on a live box is
#                      charged anyway; both are accepted for an estimate. Any spelling that runs
#                      the script counts: /abs/path/pnpm, npx pnpm, corepack pnpm. REFUSED outright
#                      when the reap LaunchAgent is not installed — without it a box bills
#                      EUR 69.49/month until a human notices.
#   C-NIGHTLY     50   `gh workflow run e2e-nightly.yml` with no heavy input — the hetzner green
#                      floor: a small k3s cluster for about an hour plus a bucket (estimate from the
#                      floor's shape; the nightly's own cost ceiling is the hard bound).
#               +1500  for EACH heavy input, PER PROVIDER the run reaches: full_bar, fabric_demo,
#                      secrets_xacct, xacct_registry, cli_demo_grid, and dimension=
#                      maxconfig|addons|full (the input's own description: "heavy + costly"). A
#                      managed-cloud max-config apply (EKS/GKE/AKS + a managed DB + 18 add-ons) for
#                      a 3–6 h run is EUR 10–20; 15 is the midpoint. cli_demo_grid reaches FOUR
#                      providers (hetzner, aws, gcp, azure), everything else one.
#               +300   for keyless_db, which is NOT a max-config run: one floor-sized cluster plus
#                      one small IAM-auth database for about 80 minutes. MEASURED 2026-11-15 in Cost
#                      Explorer (RECORD_TYPE=Usage, before credits), account 270587882865: usage
#                      was USD 0.25-0.29/day on 2026-11-10..13 (one scheduled aws leg a day) and
#                      USD 0.55 on 2026-11-14, the day the keyless aws dispatch (run 43592824666,
#                      78 min provision job) ran on top: about USD 0.30 for the leg. 300 is ~10x
#                      that on purpose: Cost Explorer lags up to a day, and an orphaned EKS
#                      control plane or RDS instance bills until the reaper finds it.
#   C-AI          10   `gh workflow run e2e-ai-nightly.yml` — real-model tokens, cents per run.
#   C-BYOMYSQL   200   `gh workflow run byo-users-managed-mysql.yml` — one Aurora MySQL db.t4g.medium
#                      and one RDS MySQL db.t4g.micro for about an hour, created and deleted by the
#                      run (#6536). Under USD 0.10 in fact; priced high on purpose.
#   C-CREDIT       0   `gh workflow run e2e-nightly.yml -f provider=<p>` where <p> is a CREDIT-FUNDED
#                      cloud (CREDIT_FUNDED_PROVIDERS below: azure, aws), whatever its other inputs.
#                      Maintainer ruling 2026-12-12: those runs draw on cloud credits (the Azure
#                      sponsorship subscription; AWS credits), not on money, so they no longer use
#                      the EUR budget, which exists to keep REAL spend low (Hetzner, GCP). It is
#                      still charged at 0 so the ledger shows every dispatch. Only an EXPLICIT
#                      `provider=` input counts: the input's default is hetzner, and a rerun is
#                      priced as before, because the run lookup cannot see the dispatch's inputs.
#   C-DRILL      100   `gh workflow run restore-drill.yml` — one spot instance in the alethia-backup AWS
#                      account for about an hour (60 GB gp3, one public IPv4), terminated by the run
#                      and by its own maximum lifetime (infra/backup-account/README.md "Cost": under
#                      USD 1 a run). Priced at the conservative EUR 1.
#   C-SELFHOST   100   `gh workflow run selfhost-nightly.yml` — the self-host L3 install on Hetzner: two
#                      disposable VMs (cx33, EUR 0.0136/h gross; cpx32 fallback, EUR 0.0569/h) for one
#                      to two hours each, deleted by the run (scripts/ci/selfhost-hcloud-vm.sh). Under
#                      EUR 0.25 a run in fact; priced at the editions spec's EUR 1.00 (section 7).
#   C-ONECLICK   100   `gh workflow run oneclick-aws.yml|oneclick-azure.yml|selfhost-stack-proof.yml|runner-template-proof.yml` — a
#                      one-click template (CloudFormation / ARM) or a direct-mode self-host stack applied
#                      for real, asserted and torn down (editions-selfhost-h9-h11 spec, section 2.3 D8 and
#                      section 3 D7). The measured shape is about 45 minutes of one 8 GiB VM: EUR 0.07–0.10
#                      at list price. A teardown that fails is caught by the next run's sweep or within
#                      three hours, and three hours of that VM is about EUR 0.30. EUR 1 is C-SELFHOST's
#                      figure for the same shape, so the two are priced alike. Priced BEFORE the workflows
#                      exist (PLANNED_WORKFLOWS below), so no dispatch can ever be the unpriced first one.
#                      runner-template-proof.yml applies the self-deployed runner template (one 0.5 vCPU
#                      Fargate task, about 15 minutes) in the e2e AWS account and destroys it; priced
#                      with the one-click class so it is never an unpriced dispatch.
#   C-BROWSER-AGENT 700 × runs   `gh workflow run browser-agent-acceptance.yml` — the beta acceptance bar
#                      (#9617): per run, a fresh production account, one small Hetzner cluster for
#                      15-30 minutes (EUR 0.05-0.30) and Claude model tokens (USD 4-8 measured shape,
#                      hard-capped by the workflow's max_usd_per_run, default USD 15). EUR 7 a run;
#                      multiplied by the `runs` input (default 3 → 2100). A `runs` the guard cannot read
#                      as a positive integer is priced at the default 3. A rerun, or a raw `gh api`
#                      dispatch whose inputs are unread, is charged the default 2100.
#   C-LOCALE2E  1500   scripts/e2e/{provisioning,keyless-db,registry,secrets}-e2e.sh run locally:
#                      the same real-cloud applies as one heavy nightly leg.
#   C-HCLOUD     100   `hcloud --context alethia-e2e|alethia-sandbox <resource> create` — the
#                      same order of cost as one sandbox bring-up.
#   C-UNKNOWN    100   a dispatch the guard cannot price from its inputs — a workflow not in the
#                      table below, a numeric workflow id, `gh workflow run` naming no workflow it can
#                      read, or a raw `gh api …/workflows/<f>/dispatches` of a priced or unknown
#                      workflow; also a rerun of a workflow not in the table. A conservative default,
#                      not a measurement. For a PRICED workflow whose inputs it cannot read (`--json`
#                      on stdin, a raw `gh api` dispatch) it is charged ON TOP of that workflow's
#                      no-input price, so the charge never falls below the known floor.
#   C-CLOUDCREATE 500  each expensive cloud CREATE, priced per command: aws ec2 run-instances|
#                      create-nat-gateway, eks create-cluster|create-nodegroup, rds create-db-instance|
#                      create-db-cluster, elasticache create-*, opensearch create-domain; gcloud
#                      [alpha|beta] container clusters create, compute instances create, sql instances
#                      create; az aks create, vm create, postgres|mysql flexible-server create, redis
#                      create; aliyun cs|ecs|rds Create*/create-* and ecs RunInstances|run-instances. An
#                      estimate of a day of a managed cluster/database/NAT left running; every other
#                      cloud command (reads AND other writes) is free.
#   C-RERUN            `gh run rerun <id>` — the run's workflow is looked up over the REST API and
#                      priced from the same table: free → 0, prod → 0, e2e-ai → 10,
#                      byo-users-managed-mysql → 200, restore-drill → 100, selfhost-nightly → 100,
#                      oneclick-aws|oneclick-azure|selfhost-stack-proof → 100, not in the table → 100
#                      (C-UNKNOWN). An
#                      e2e-nightly rerun is charged per "Provision" job it runs again (all of them;
#                      only the failed ones with --failed; the one named with --job): 50 for a
#                      SCHEDULED run (the floor is the only scheduled dimension) and 1550 for a
#                      dispatched one, because a run object carries no inputs and a dispatch may
#                      have been heavy. A rerun with no run id, or whose lookup fails, is refused
#                      (R-RERUN).
#
# ── ALWAYS REFUSED ──────────────────────────────────────────────────────────────────────────────
# The maintainer's ruling (2026-11-22): the ONLY spend refusal is the budget itself, plus the rules
# that keep the budget and its reaper honest, plus wrong-account protection. Anything else an
# instructed agent does is priced (above) or free (below), never refused.
#   R-BUDGET     a charge that would take the rolling 7-day total over the budget.
#   R-LEDGER     writing, moving or deleting the ledger (that would reset the budget), or a ledger
#                that cannot be read, written, appended to or read back while charging.
#   R-REAP       anything that stops the box being reaped: `env:box` without the LaunchAgent,
#                `pnpm env:timer off`, touching ALETHIA_REAP_AFTER_MIN, or unloading/editing
#                ~/Library/LaunchAgents/io.alethialabs.sandbox-reap.plist.
#   R-RERUN      a rerun the guard cannot look up to price: no literal run id, a non-numeric job
#                id, a failed or empty run/job lookup.
#   R-NOJQ       no jq, and the payload mentions a priced or refused action (see above).
#   R-NIGHTLY    e2e-nightly with alibaba_allow_prepaid (~USD 150/month, non-refundable) or
#                azure_redis_allow_known_bad (a measured capacity failure, orphan risk).
#   R-HCLOUD     any hcloud mutation without an explicit disposable --context (the default
#                context on this Mac is ANOTHER COMPANY's production — wrong-account protection,
#                not spend), or with HCLOUD_TOKEN set.
#
# FREE AND ALLOWED: every workflow classed `free` or `prod` in the table — production deploy,
# release and infra workflows dispatch and rerun at no charge, because production ships through
# them when the maintainer instructs it (guard-merge.sh still governs promotion merges) — gh run
# cancel, `gh variable set|delete` of any variable, every aws/gcloud/az/aliyun command other than
# the C-CLOUDCREATE creates (s3 writes, IAM, resizes, deletes included), the stripe CLI including
# --live, vercel including --prod/promote/rollback, pnpm env:up|push|logs|status|down|reap, every
# read. A literal live Stripe key in a command is guard-secrets.sh's concern, not this file's.
#
# gh's global flags before the subcommand are parsed by lib/cmdline.sh, so a command spelled that
# way is priced like any other.
#
# BOUNDARIES — deliberately NOT caught here:
#   · spend inside a script file, an alias, or text built at run time (`eval`).
#   · Write/Edit tool calls on the plist or the ledger (this hook sees Bash only).
#   · cloud consoles, the Stripe/Vercel MCP tools, anything that is not a Bash command.
#   · the price is an ESTIMATE taken before the run; the ledger is not reconciled with invoices.
#   · a cloud create NOT in the C-CLOUDCREATE list (a load balancer, a GPU node via an IaC tool,
#     terraform/tofu, a CloudFormation stack, kubectl scaling a node group) is free here.
#   · heavy e2e-nightly inputs passed through `--json` or a raw `gh api` dispatch are unread: the
#     charge is the floor + C-UNKNOWN, not the heavy price, and R-NIGHTLY cannot see them.

SPEND_BUDGET_EUR_7D=80
SPEND_WINDOW_SEC=604800
# Clouds whose e2e-nightly dispatches run on credits, not money (C-CREDIT, ruling 2026-12-12).
# Removing one puts its runs back on the EUR budget.
CREDIT_FUNDED_PROVIDERS="azure aws"

_self="${BASH_SOURCE[0]}"
case "$_self" in */*) HOOK_DIR="${_self%/*}" ;; *) HOOK_DIR="." ;; esac
# THE MAINTAINED COPY IS THE PRIVATE HARNESS'S (#7975). Where it is cloned beside this checkout
# (`../harness`, the maintainer's layout), this in-tree copy hands every call to it — the hook payload
# on stdin and any flag (--status, --self-test) alike — so the two registered copies price with ONE
# table: the harness's, re-priced from list prices on 2026-12-22. Before this, both ran and the older
# in-tree table refused what the harness admitted (a Hetzner full bar at its old EUR 15.50). Without
# a harness clone (a fork, CI) this file is the guard, unchanged. Both copies deduplicate on the hook
# input's tool_use_id, so the call is still charged once.
_harness_guard="$HOOK_DIR/../../../harness/hooks/guard-spend.sh"
if [ -f "$_harness_guard" ] && [ -f "${_harness_guard%/*}/lib/cmdline.sh" ]; then
	exec bash "$_harness_guard" "$@"
fi
# shellcheck source=lib/cmdline.sh
. "$HOOK_DIR/lib/cmdline.sh"

LEDGER_DIR="$HOME/.alethia"
LEDGER="$LEDGER_DIR/spend-ledger.jsonl"
REAP_PLIST="$HOME/Library/LaunchAgents/io.alethialabs.sandbox-reap.plist"

# ── the workflow table ──────────────────────────────────────────────────────────────────────────
# EVERY workflow in .github/workflows must be classified here — a dispatch can only start a
# workflow_dispatch one, but `gh run rerun` can re-run any of them. --self-test checks both
# directions (an unclassified workflow, and an entry naming no file).
#   free     costs nothing worth metering (CI minutes on the repo's own runners)
#            (spend-report.yml: read-only cost APIs — 4 Cost Explorer requests per AWS account, two accounts, at USD 0.01 each — and one email)
#            (backup-status.yml: a few S3 GETs of small JSON pointers in the backup account, inside the free tier)
#            (stripe-setup.yml: Stripe TEST-mode API calls only — test mode bills nothing; a live key is refused)
#            (agent-evals.yml: a GitHub-hosted runner and a Postgres service container; no cloud, no model, no secrets)
#            (actions-cache-prune.yml: deletes this repo's own Actions cache entries over the REST API; no cloud)
#            (selfhost-static.yml: L1 static checks, helm lint/template, hermetic restore test; GitHub-hosted, no cloud, no secrets)
#            (selfhost-compose.yml: L2 compose install, re-run, backup/restore of public GHCR images; GitHub-hosted, no cloud)
#            (selfhost-release.yml: L3 install at a tag, backup/restore, upgrade; GitHub-hosted, no cloud; its Hetzner
#             leg is the separate selfhost-nightly.yml, class selfhost)
#            (selfhost-helm.yml: L4 the chart on kind; GitHub-hosted, no cloud, no secrets)
#            (e2e-sso.yml: the console and a Keycloak container on a GitHub-hosted runner; no cloud, no secrets)
#   prod    ships or changes production — free (0); kept as its own class so the table still says
#            which workflows touch production
#            (release-chart.yml: publishes the release chart and third-party mirrors to GHCR; a pull request runs it as a dry run against a local registry. GitHub-hosted, free)
#   nightly  priced from its inputs (C-NIGHTLY)
#   ai       C-AI
#   byomysql C-BYOMYSQL
#   drill    C-DRILL
#   selfhost C-SELFHOST
#   oneclick C-ONECLICK
#   browseragent C-BROWSER-AGENT (priced from its `runs` input)
#
# The table matches a workflow by FILE NAME, so it also prices a dispatch or rerun of the same file
# in alethialabs-io/ops (`gh workflow run restore-drill.yml --repo alethialabs-io/ops`). These moved
# there in #7970 and no longer exist here; --self-test accepts them as absent, and fails if one comes
# back here while still listed (then drop it from this list).
OPS_REPO_WORKFLOWS="backup-status.yml restore-drill.yml spend-report.yml"
# Workflows PRICED BEFORE THEY EXIST: the spec puts the price row ahead of the workflow (H10-0c before
# H10b and H11), so the first dispatch is never an unpriced one. --self-test accepts each as absent OR
# present; once a file has landed, its entry here is inert and may be dropped in any later edit.
PLANNED_WORKFLOWS="selfhost-stack-proof.yml"
wf_class() {
	case "$1" in
	ci.yml | release-gate.yml | release-gate-label.yml | codeql.yml | validate-runner.yml | workflow-health.yml | \
		merge-signal-health.yml | addon-render-determinism.yml | catalog-drift.yml | compat-drift.yml | \
		posthog-error-issues.yml | gate-fixme-currency.yml | template-proof-currency.yml | programme.yml | programme-live.yml | e2e-proof-pr.yml | \
		go-floors-rerecord.yml | e2e-issuer-health.yml | e2e-orphan-reaper.yml | hcloud-zone-probe.yml | hcloud-image-cache-prune.yml | \
		branch-flow-guard.yml | cla.yml | close-on-dev-merge.yml | byo-admission-kind.yml | platform-kind.yml | \
		spend-report.yml | backup-status.yml | stripe-setup.yml | version-packages.yml | \
		ui-conformance-scoreboard.yml | agent-evals.yml | dependabot-overrides-sync.yml | restore-drill-selftest.yml | \
		actions-cache-prune.yml | selfhost-static.yml | selfhost-compose.yml | selfhost-release.yml | selfhost-helm.yml | \
		e2e-sso.yml | oneclick-static.yml | image-hygiene.yml | capture-plan-fixtures.yml | exercise-state-nightly.yml | exercise-mcp-nightly.yml | exercise-cli-nightly.yml | exercise-plan-sweep.yml)
		echo free
		;;
	deploy-*.yml | release-cli.yml | release-runner.yml | release-platform.yml | release-chart.yml | release-please.yml | publish-cli-release-metadata.yml | \
		mirror-cli.yml | mirror-skills.yml | infra-*.yml | promote.yml | backup-box-setup.yml | release-packages.yml | \
		publish-mcp-registry.yml)
		echo prod
		;;
	e2e-nightly.yml) echo nightly ;;
	e2e-ai-nightly.yml) echo ai ;;
	byo-users-managed-mysql.yml) echo byomysql ;;
	restore-drill.yml) echo drill ;;
	selfhost-nightly.yml) echo selfhost ;;
	oneclick-aws.yml | oneclick-azure.yml | selfhost-stack-proof.yml | runner-template-proof.yml) echo oneclick ;;
	browser-agent-acceptance.yml) echo browseragent ;;
	*) echo unknown ;;
	esac
}

# ── money ──────────────────────────────────────────────────────────────────────────────────────
eur() { printf '%d.%02d' $(($1 / 100)) $(($1 % 100)); }

now_epoch() {
	NOW="$(date +%s)"
}

# window_cents — sets WINDOW_CENTS: the sum of every charge in the last 7 days. FAILS (1) when the
# ledger exists and cannot be read, or holds a line that does not parse — the caller refuses then:
# reading an unreadable ledger as "empty" is how a budget stops being enforced without a sign.
window_cents() {
	WINDOW_CENTS=0
	[ -e "$LEDGER" ] || return 0
	[ -r "$LEDGER" ] || return 1
	WINDOW_CENTS="$(awk -v since=$((NOW - SPEND_WINDOW_SEC)) '
		/^[[:space:]]*$/ { next }
		!/"ts":[0-9]+/ || !/"cents":[0-9]+/ { bad++; next }
		{
			ts = $0; sub(/.*"ts":/, "", ts); sub(/[^0-9].*/, "", ts)
			c = $0; sub(/.*"cents":/, "", c); sub(/[^0-9].*/, "", c)
			if (ts + 0 >= since) s += c
		}
		END { if (bad) exit 3; print s + 0 }' "$LEDGER" 2>/dev/null)" || return 1
	case "$WINDOW_CENTS" in '' | *[!0-9]*) return 1 ;; esac
	return 0
}

refuse() { # <rule-id> <what> [why]
	{
		echo "BLOCKED (guard-spend ${1}): ${2}"
		if [ -n "${3:-}" ]; then
			echo ""
			echo "  ${3}"
		fi
		echo ""
		echo "  Spend outside the EUR ${SPEND_BUDGET_EUR_7D}/7-day envelope is the maintainer's: ask the maintainer."
		echo "  Ledger: pnpm spend:status"
	} >&2
	exit 2
}

CHARGES=()
charge() { # <rule-id> <cents> <label>
	CHARGES+=("$1|$2|$3")
}

json_str() { # escape for a JSON string, no fork
	local s="$1"
	s="${s//\\/\\\\}"
	s="${s//\"/\\\"}"
	s="${s//$'\n'/ }"
	s="${s//$'\t'/ }"
	s="${s//$'\r'/ }"
	printf '%s' "${s:0:240}"
}

# tool_use_id — sets TOOL_USE_ID from the hook payload, or empty when there is none usable. Only
# [A-Za-z0-9_-], at most 128 characters: anything else is treated as ABSENT, which charges (a
# double charge at worst), never as a key that could match a line it should not.
TOOL_USE_ID=""
PAYLOAD=""
tool_use_id() {
	local v
	v="$(jq -r '.tool_use_id // "" | strings' <<<"$PAYLOAD" 2>/dev/null)" || v=""
	case "$v" in '' | *[!A-Za-z0-9_-]*) v="" ;; esac
	[ ${#v} -le 128 ] || v=""
	TOOL_USE_ID="$v"
}

settle() {
	[ ${#CHARGES[@]} -gt 0 ] || return 0
	tool_use_id
	local c id cents label total=0 desc=""
	for c in "${CHARGES[@]}"; do
		cents="${c#*|}"
		cents="${cents%%|*}"
		total=$((total + cents))
	done
	mkdir -p "$LEDGER_DIR" 2>/dev/null
	if ! [ -d "$LEDGER_DIR" ] || ! [ -w "$LEDGER_DIR" ]; then
		# @mut ledger-dir
		refuse R-LEDGER "the spend ledger directory $LEDGER_DIR cannot be created or written, so this charge cannot be recorded. Nothing was run." \
			"Fix the directory (permissions, a full disk) and run the command again."
	fi
	# Serialise the check-and-append across instances. A lock older than 60 s is a crashed hook.
	local lock="$LEDGER_DIR/spend-ledger.lock" tries=0
	while ! mkdir "$lock" 2>/dev/null; do
		tries=$((tries + 1))
		if [ "$tries" -gt 50 ]; then
			if [ -n "$(find "$lock" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then
				rmdir "$lock" 2>/dev/null
				continue
			fi
			refuse R-BUDGET "the spend ledger is locked by another instance; nothing was charged or run." "Try again in a moment."
		fi
		sleep 0.1
	done
	now_epoch
	if [ -e "$LEDGER" ] && ! [ -w "$LEDGER" ]; then
		rmdir "$lock" 2>/dev/null
		# @mut ledger-unwritable
		refuse R-LEDGER "the spend ledger $LEDGER cannot be written, so this charge cannot be recorded. Nothing was run."
	fi
	if ! window_cents; then
		rmdir "$lock" 2>/dev/null
		# @mut ledger-unreadable
		refuse R-LEDGER "the spend ledger $LEDGER cannot be read or holds a line that does not parse, so the 7-day total is unknown. Nothing was run." \
			"Inspect it with pnpm spend:status; a ledger that cannot be read must not count as an empty one."
	fi
	# The other registered copy of this guard already charged THIS tool call: record nothing, and
	# do not re-run the budget check against a total that already includes this charge.
	if [ -n "$TOOL_USE_ID" ] && [ -f "$LEDGER" ] && grep -qF "\"tool_use\":\"$TOOL_USE_ID\"}" "$LEDGER" 2>/dev/null; then
		rmdir "$lock" 2>/dev/null
		echo "guard-spend: this tool call ($TOOL_USE_ID) is already charged — another registered copy of this guard recorded it; not charged again." >&2
		# @mut dedupe
		return 0
	fi
	local budget=$((SPEND_BUDGET_EUR_7D * 100)) after=$((WINDOW_CENTS + total)) before_cents="$WINDOW_CENTS"
	if [ "$after" -gt "$budget" ]; then
		rmdir "$lock" 2>/dev/null
		for c in "${CHARGES[@]}"; do
			id="${c%%|*}"
			label="${c##*|}"
			cents="${c#*|}"
			cents="${cents%%|*}"
			desc="$desc
    $label — EUR $(eur "$cents") ($id)"
		done
		refuse R-BUDGET "this command costs EUR $(eur "$total"):$desc" \
			"Rolling 7-day total EUR $(eur "$WINDOW_CENTS") + EUR $(eur "$total") = EUR $(eur "$after"), over the EUR ${SPEND_BUDGET_EUR_7D} budget."
	fi
	local utc session
	utc="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	session="${CLAUDE_CODE_SESSION_ID:-${CODEX_SESSION_ID:-}}"
	for c in "${CHARGES[@]}"; do
		id="${c%%|*}"
		label="${c##*|}"
		cents="${c#*|}"
		cents="${cents%%|*}"
		# tool_use stays the LAST field: dedupe matches it anchored at the end of the line.
		if ! printf '{"ts":%s,"utc":"%s","cents":%s,"eur":"%s","rule":"%s","action":"%s","session":"%s","cwd":"%s","tool_use":"%s"}\n' \
			"$NOW" "$utc" "$cents" "$(eur "$cents")" "$id" "$(json_str "$label")" "$(json_str "$session")" "$(json_str "$CWD")" "$TOOL_USE_ID" >>"$LEDGER" 2>/dev/null; then
			rmdir "$lock" 2>/dev/null
			# @mut ledger-append
			refuse R-LEDGER "could not append this charge to $LEDGER (a full disk, or the file vanished), so it cannot be recorded. Nothing was run."
		fi
	done
	# Read the charge BACK before saying it was taken: a write that "succeeded" into the void
	# (a ledger replaced by /dev/null, a filesystem that drops writes) must not count as recorded.
	if ! window_cents || [ "$WINDOW_CENTS" != $((before_cents + total)) ]; then
		rmdir "$lock" 2>/dev/null
		# @mut ledger-verify
		refuse R-LEDGER "the charge did not read back from $LEDGER (expected EUR $(eur $((before_cents + total))), read EUR $(eur "${WINDOW_CENTS:-0}")). Nothing was run."
	fi
	rmdir "$lock" 2>/dev/null
	echo "guard-spend: charged EUR $(eur "$total") — rolling 7-day total EUR $(eur "$after") of EUR ${SPEND_BUDGET_EUR_7D}." >&2
}

# ── helpers ────────────────────────────────────────────────────────────────────────────────────
EXPORTS=""
env_lookup() { # <NAME> — ENV_VAL from the prefix, an earlier export, or the hook's env
	local name="$1" line
	ENV_VAL=""
	while IFS= read -r line; do
		case "$line" in "$name="*) ENV_VAL="${line#*=}" ;; esac
	done <<<"$EXPORTS$SEG_ENV"
	if [ -z "$ENV_VAL" ] && [ -n "${!name:-}" ]; then ENV_VAL="${!name}"; fi
	ENV_VAL="${ENV_VAL//\"/}"
	ENV_VAL="${ENV_VAL//\'/}"
}

nonflag_words() { # NF: words after TOK[0] that are neither flags nor a known flag's value
	local i n=${#TOK[@]} a skip=0
	NF=()
	for ((i = 1; i < n; i++)); do
		a="${TOK[$i]}"
		if [ "$skip" = 1 ]; then
			skip=0
			continue
		fi
		case "$a" in
		--profile | --region | --output | -o | --endpoint-url | --query | --color | --context | --project | --zone | \
			--subscription | -g | --resource-group | -n | --name | --format | --account | --configuration) skip=1 ;;
		-*) ;;
		*) NF+=("$a") ;;
		esac
	done
}

# ── rules ──────────────────────────────────────────────────────────────────────────────────────
# Anchored at the start of the segment: the program that RUNS must be pnpm/npm/yarn or the script
# itself — `git commit -m "… pnpm env:box …"` is text, and charging it would be a false spend.
# The third spelling is the public shim (`bash scripts/harness.sh env:box`), which `pnpm env:*` runs
# now that the in-tree env.sh is gone and which execs the private harness's scripts/env.sh (#8567).
ENVBOX_RE='^(pnpm|yarn|npm)[[:space:]]([^;&|]*[[:space:]])?env:box([[:space:]]|$)|^((ba)?sh[[:space:]]+)?[^[:space:]]*scripts/env\.sh[[:space:]]+box([[:space:]]|$)|^((ba)?sh[[:space:]]+)?[^[:space:]]*scripts/harness\.sh[[:space:]]+env:box([[:space:]]|$)'
TIMER_OFF_RE='^(pnpm|yarn|npm)[[:space:]]([^;&|]*[[:space:]])?env:timer[[:space:]]+off([[:space:]]|$)|^((ba)?sh[[:space:]]+)?[^[:space:]]*scripts/env\.sh[[:space:]]+timer[[:space:]]+off([[:space:]]|$)|^((ba)?sh[[:space:]]+)?[^[:space:]]*scripts/harness\.sh[[:space:]]+env:timer[[:space:]]+off([[:space:]]|$)'
LOCAL_E2E_RE='^((ba)?sh[[:space:]]+)?[^[:space:]]*scripts/e2e/(provisioning|keyless-db|registry|secrets)-e2e\.sh'
# A program that EDITS or REMOVES a file, for the plist/ledger/threshold rules.
MUTATORS=" rm mv cp sed perl tee truncate unlink shred plutil defaults chmod chflags ln install dd ed ex vi vim nano : "

# box_seg — sets BSEG: SEG with a leading npx/pnpx/bunx/corepack wrapper dropped and the program
# reduced to its basename, so `/opt/homebrew/bin/pnpm env:box`, `npx pnpm env:box` and
# `corepack pnpm env:box` all read as `pnpm env:box`.
box_seg() {
	local s="$SEG" first
	first="${s%%[[:space:]]*}"
	case "${first##*/}" in npx | pnpx | bunx | corepack)
		s="${s#"$first"}"
		s="${s#"${s%%[![:space:]]*}"}"
		first="${s%%[[:space:]]*}"
		;;
	esac
	# @mut box-wrapper
	s="${first##*/}${s#"$first"}"
	BSEG="$s"
}

rule_box() {
	box_seg
	if [[ "$BSEG" =~ $TIMER_OFF_RE ]]; then
		refuse R-REAP "\`env:timer off\` removes the only thing that reaps an idle box." \
			"The box bills by the hour it EXISTS (EUR 69.49/month left up). Reap by hand with pnpm env:reap --now; leave the timer on."
	fi
	if [[ "$BSEG" =~ $ENVBOX_RE ]]; then
		[ -f "$REAP_PLIST" ] ||
			refuse R-REAP "\`env:box\` with no reap LaunchAgent installed ($REAP_PLIST is missing)." \
				"Install the idle reaper first — pnpm env:timer — so a forgotten box dies within 90 minutes instead of billing all month."
		charge C-BOX 100 "env:box (sandbox bring-up)"
	fi
	return 0
}

# The threshold: SETTING it (a prefix or an export) or EDITING it with a file-mutating program.
# Mentioning it — a commit message, a grep — is text and passes.
rule_reap_settings() {
	local raw="$1" prog="${TOK[0]##*/}"
	case "$SEG_ENV$EXPORTS" in *ALETHIA_REAP_AFTER_MIN=*)
		refuse R-REAP "the command sets ALETHIA_REAP_AFTER_MIN, the idle threshold the reaper uses." \
			"Changing when the box is reaped changes what it costs; that is a reviewed change to the harness's scripts/env.sh, not a command."
		;;
	esac
	case "$raw" in *ALETHIA_REAP_AFTER_MIN*)
		case "$MUTATORS" in *" $prog "*)
			refuse R-REAP "\`$prog\` edits ALETHIA_REAP_AFTER_MIN, the idle threshold the reaper uses." \
				"Changing when the box is reaped changes what it costs; that is a reviewed change to the harness's scripts/env.sh, not a command."
			;;
		esac
		;;
	esac
	case "$raw" in *io.alethialabs.sandbox-reap*)
		if [ "$prog" = launchctl ]; then
			case "${TOK[1]:-}" in list | print) return 0 ;; esac
		else
			case "$MUTATORS" in *" $prog "*) ;; *) return 0 ;; esac
		fi
		refuse R-REAP "\`$prog\` changes the sandbox-reap LaunchAgent." \
			"pnpm env:timer [on|status] manages it; turning it off or editing it is the maintainer's."
		;;
	esac
	return 0
}

# Redirection onto the ledger or the plist, judged on the RAW segment BEFORE the inspection
# carve-out: `echo x > ~/.alethia/spend-ledger.jsonl` is an ordinary echo otherwise.
rule_redirect() {
	local raw="$1" t
	while [[ "$raw" =~ \>+[[:space:]]*([^[:space:]\>]+) ]]; do
		t="${BASH_REMATCH[1]}"
		raw="${raw#*"${BASH_REMATCH[0]}"}"
		case "$t" in
		*spend-ledger*) refuse R-LEDGER "a redirection overwrites the spend ledger, which would reset the budget." ;;
		*io.alethialabs.sandbox-reap*) refuse R-REAP "a redirection overwrites the sandbox-reap LaunchAgent." ;;
		esac
	done
	return 0
}

rule_ledger() {
	local raw="$1" a prog="${TOK[0]##*/}"
	case "$raw" in *spend-ledger*)
		case "$MUTATORS" in *" $prog "*)
			refuse R-LEDGER "\`$prog\` writes, moves or deletes the spend ledger." "Read it with pnpm spend:status."
			;;
		esac
		;;
	esac
	case "${TOK[0]##*/}" in rm | mv | unlink | shred | truncate)
		for a in "${TOK[@]:1}"; do
			case "$a" in -*) continue ;; esac
			cmdline_has_var "${a#\$HOME}" && continue
			cmdline_abspath "$a" "${DIR:-/}"
			case "$LEDGER" in "$ABSPATH" | "$ABSPATH"/*)
				refuse R-LEDGER "\`${TOK[0]} $a\` deletes the spend ledger, which would reset the budget."
				;;
			esac
		done
		;;
	esac
	return 0
}

# gh workflow run <workflow> [flags] — price it, or refuse it.
rule_workflow() {
	local rest wf="" inputs=() i n a k v
	rest="${SEG#*workflow}"
	rest="${rest#"${rest%%[![:space:]]*}"}"
	rest="${rest#run}"
	rest="${rest#"${rest%%[![:space:]]*}"}"
	case "$rest" in
	\"*)
		wf="${rest#\"}"
		wf="${wf%%\"*}"
		;;
	\'*)
		wf="${rest#\'}"
		wf="${wf%%\'*}"
		;;
	*) wf="${rest%%[[:space:]]*}" ;;
	esac
	# flags precede the workflow too (`gh workflow run --ref dev x.yml`): find the first non-flag
	case "$wf" in -*)
		n=${#TOK[@]}
		wf=""
		for ((i = 3; i < n; i++)); do
			a="${TOK[$i]}"
			case "$a" in
			--ref | -r | --repo | -R) i=$((i + 1)) ;;
			-f | -F | --field | --raw-field) i=$((i + 1)) ;;
			-*) ;;
			*)
				wf="$a"
				break
				;;
			esac
		done
		;;
	esac
	if [ -z "$wf" ]; then
		charge C-UNKNOWN 100 "gh workflow run (no workflow the guard can read)"
		return 0
	fi
	local file="$wf"
	case "$wf" in
	*.yml | *.yaml) file="${wf##*/}" ;;
	*[!0-9]*)
		file="$(wf_file_for_name "$wf")"
		;;
	*)
		charge C-UNKNOWN 100 "gh workflow run $wf (numeric workflow id, not priceable)"
		return 0
		;;
	esac
	local class
	class="$(wf_class "$file")"
	case "$class" in
	free | prod) return 0 ;;
	unknown)
		charge C-UNKNOWN 100 "gh workflow run $wf (not in guard-spend.sh's workflow table)"
		return 0
		;;
	esac
	# Inputs on stdin cannot be read: surcharge, then price the -f inputs that ARE visible as usual.
	case " $SEG " in *" --json"*)
		charge C-UNKNOWN 100 "gh workflow run $file --json (inputs on stdin, unread)"
		;;
	esac
	# collect the -f/-F inputs
	n=${#TOK[@]}
	for ((i = 3; i < n; i++)); do
		a="${TOK[$i]}"
		case "$a" in
		-f | -F | --field | --raw-field) inputs+=("${TOK[$((i + 1))]:-}") && i=$((i + 1)) ;;
		--field=* | --raw-field=*) inputs+=("${a#*=}") ;;
		-f?* | -F?*) inputs+=("${a#-?}") ;;
		esac
	done
	if [ "$class" = ai ]; then
		charge C-AI 10 "gh workflow run $file"
		return 0
	fi
	if [ "$class" = byomysql ]; then
		charge C-BYOMYSQL 200 "gh workflow run $file"
		return 0
	fi
	if [ "$class" = drill ]; then
		charge C-DRILL 100 "gh workflow run $file"
		return 0
	fi
	if [ "$class" = selfhost ]; then
		charge C-SELFHOST 100 "gh workflow run $file"
		return 0
	fi
	if [ "$class" = oneclick ]; then
		charge C-ONECLICK 100 "gh workflow run $file"
		return 0
	fi
	if [ "$class" = browseragent ]; then
		# 700 per run × the `runs` input (default 3). Anything not a positive integer is priced at the
		# default, never below it.
		local runs=3
		for a in "${inputs[@]}"; do
			case "$a" in
			runs=[1-9] | runs=[1-9][0-9]) runs="${a#runs=}" ;;
			esac
		done
		charge C-BROWSER-AGENT $((700 * runs)) "gh workflow run $file (runs=$runs × EUR 7)"
		return 0
	fi
	# nightly
	local heavy=0 keyless=0 providers=1 names="" maxcfg=0 provider=""
	for a in "${inputs[@]}"; do
		k="${a%%=*}"
		v="${a#*=}"
		# GitHub coerces a boolean input case-insensitively, so `full_bar=TRUE` is a true
		# @mut nightly-case
		v="$(printf '%s' "$v" | tr '[:upper:]' '[:lower:]')"
		case "$k=$v" in
		provider=?*)
			provider="$v"
			;;
		alibaba_allow_prepaid=true)
			refuse R-NIGHTLY "e2e-nightly with alibaba_allow_prepaid=true buys a PREPAID resource (~USD 150/month, a teardown may not refund it)." ;;
		azure_redis_allow_known_bad=true)
			refuse R-NIGHTLY "e2e-nightly with azure_redis_allow_known_bad=true buys an apply in a region with a MEASURED capacity failure (orphan risk, #3078)." ;;
		full_bar=true | dimension=maxconfig | dimension=addons | dimension=full)
			# full_bar=true and dimension=full|maxconfig|addons are the same max-config run: once.
			if [ "$maxcfg" = 0 ]; then
				maxcfg=1
				heavy=$((heavy + 1))
				names="$names $k"
			fi
			;;
		fabric_demo=true | secrets_xacct=true | xacct_registry=true)
			heavy=$((heavy + 1))
			names="$names $k"
			;;
		cli_demo_grid=true)
			heavy=$((heavy + 1))
			providers=4
			names="$names $k"
			;;
		keyless_db=?*)
			# Priced from a measurement, not the max-config midpoint (see C-NIGHTLY above).
			if [ "$keyless" = 0 ]; then
				keyless=1
				names="$names $k"
			fi
			;;
		esac
	done
	# C-CREDIT (see the table at the top): an explicit credit-funded provider costs no money.
	case " $CREDIT_FUNDED_PROVIDERS " in
	*" $provider "*)
		if [ -n "$provider" ]; then
			charge C-CREDIT 0 "gh workflow run e2e-nightly.yml (provider=$provider, credit-funded:${names:- floor only})"
			return 0
		fi
		;;
	esac
	local cents=$((50 + heavy * 1500 * providers + keyless * 300 * providers))
	charge C-NIGHTLY "$cents" "gh workflow run e2e-nightly.yml (floor + $heavy heavy + $keyless keyless × $providers provider(s):${names:- none})"
}

wf_file_for_name() { # <workflow name> — print the file whose `name:` it is (or the name back)
	# ALETHIA_APP_DIR first: a copy of this hook outside the app checkout (#7975) reads the app's
	# workflows. Unset, the resolution is unchanged (#8054).
	local root="${ALETHIA_APP_DIR:-${CLAUDE_PROJECT_DIR:-$HOOK_DIR/../..}}" f
	f="$(grep -lE "^name:[[:space:]]*[\"']?$(printf '%s' "$1" | sed 's/[][\.*^$(){}?+|/]/\\&/g')[\"']?[[:space:]]*$" "$root"/.github/workflows/*.yml 2>/dev/null | head -1)"
	if [ -n "$f" ]; then printf '%s' "${f##*/}"; else printf '%s' "$1"; fi
}

# gh run rerun [<run-id>] [--failed] [--job <id>] — price it from the run's own workflow.
# gh_lookup <out-var> <gh args…> — run a read-only gh lookup; on failure set GH_ERR to gh's own
# error line (`HTTP 404: Not Found …`) and return 1. On an HTTP error gh prints the JSON error
# body on STDOUT, so the output is never trusted unless gh exited 0.
gh_lookup() {
	local __var="$1" __out __err __rc
	shift
	__err="$(mktemp "${TMPDIR:-/tmp}/alethia-gh-err.XXXXXX")"
	__out="$(cd "${DIR:-.}" 2>/dev/null && gh "$@" 2>"$__err")"
	__rc=$?
	GH_ERR="$(grep -v '^[[:space:]]*$' "$__err" | head -1)"
	rm -f "$__err"
	if [ "$__rc" != 0 ]; then
		printf -v "$__var" '%s' ""
		[ -n "$GH_ERR" ] || GH_ERR="gh exited $__rc"
		return 1
	fi
	printf -v "$__var" '%s' "$__out"
}

# rerun_repo <owner/repo> — the repository a rerun's `-R/--repo` names (before or after `rerun`).
rerun_repo() { RERUN_REPO="$1"; }

rule_rerun() {
	local i n=${#TOK[@]} a id="" job="" failed=0 info wf ev cls repo jobs count=0 per cents
	RERUN_REPO="$CMDLINE_GH_REPO"
	for ((i = 3; i < n; i++)); do
		a="${TOK[$i]}"
		case "$a" in
		-R | --repo)
			# @mut rerun-repo-after
			rerun_repo "${TOK[$((i + 1))]:-}"
			i=$((i + 1))
			;;
		--repo=*) rerun_repo "${a#--repo=}" ;;
		-R?*) rerun_repo "${a#-R}" ;;
		--failed) failed=1 ;;
		-j | --job)
			job="${TOK[$((i + 1))]:-}"
			i=$((i + 1))
			;;
		--job=*) job="${a#--job=}" ;;
		-*) ;;
		*) [ -n "$id" ] || id="$a" ;;
		esac
	done
	repo="${RERUN_REPO:-"{owner}/{repo}"}"
	if [ -z "$id" ] && [ -n "$job" ]; then
		case "$job" in *[!0-9]*) refuse R-RERUN "\`gh run rerun --job $job\`: the job id is not a number the guard can look up." ;; esac
		gh_lookup id api "repos/$repo/actions/jobs/$job" --jq '.run_id' ||
			refuse R-RERUN "could not look up job $job to find its run, so the rerun cannot be priced: $GH_ERR"
	fi
	case "$id" in "" | *[!0-9]*)
		# @mut rerun-noid
		refuse R-RERUN "\`gh run rerun ${id:-<no id>}\`: the run id is not a literal number the guard can look up before the command runs, so the rerun cannot be priced." \
			"Resolve the id in one command, then rerun it by number in the next: gh run rerun <run-id> [--failed]"
		;;
	esac
	if ! gh_lookup info api "repos/$repo/actions/runs/$id" --jq '.path + " " + .event'; then
		# @mut rerun-lookup-error
		refuse R-RERUN "could not look up run $id${RERUN_REPO:+ in $RERUN_REPO}, so the rerun cannot be priced: $GH_ERR"
	fi
	wf="${info%% *}"
	ev="${info#* }"
	wf="${wf%%@*}"
	wf="${wf##*/}"
	if [ -z "$info" ] || [ -z "$wf" ]; then
		# @mut rerun-lookup
		refuse R-RERUN "could not look up run $id (offline, or not a run in ${RERUN_REPO:-this repository}), so the rerun cannot be priced."
	fi
	cls="$(wf_class "$wf")"
	case "$cls" in
	free | prod) return 0 ;;
	unknown)
		charge C-UNKNOWN 100 "gh run rerun $id ($wf, not in guard-spend.sh's workflow table)"
		return 0
		;;
	ai)
		charge C-RERUN 10 "gh run rerun $id ($wf)"
		return 0
		;;
	byomysql)
		charge C-RERUN 200 "gh run rerun $id ($wf)"
		return 0
		;;
	drill)
		charge C-RERUN 100 "gh run rerun $id ($wf)"
		return 0
		;;
	selfhost | oneclick)
		charge C-RERUN 100 "gh run rerun $id ($wf)"
		return 0
		;;
	browseragent)
		# A run object carries no inputs: priced at the default runs=3.
		charge C-RERUN 2100 "gh run rerun $id ($wf, runs unread → 3 × EUR 7)"
		return 0
		;;
	esac
	# nightly: one charge per Provision job the rerun runs again
	gh_lookup jobs run view "$id" ${RERUN_REPO:+-R "$RERUN_REPO"} --json jobs \
		--jq '.jobs[] | "\(.databaseId)\t\(.conclusion)\t\(.name)"' ||
		refuse R-RERUN "could not list the jobs of run $id, so the rerun cannot be priced: $GH_ERR"
	[ -n "$jobs" ] || refuse R-RERUN "run $id lists no jobs, so the rerun cannot be priced."
	local jid conc name
	while IFS=$'\t' read -r jid conc name; do
		case "$name" in Provision*) ;; *) continue ;; esac
		if [ -n "$job" ]; then
			[ "$jid" = "$job" ] || continue
		elif [ "$failed" = 1 ]; then
			case "$conc" in failure | cancelled | timed_out | startup_failure) ;; *) continue ;; esac
		fi
		count=$((count + 1))
	done <<<"$jobs"
	[ "$count" -gt 0 ] || return 0
	if [ "$ev" = schedule ]; then per=50; else per=1550; fi
	cents=$((count * per))
	charge C-RERUN "$cents" "gh run rerun $id (e2e-nightly, $count Provision job(s), $ev run)"
}

rule_gh() {
	local sub="${TOK[1]:-}" verb="${TOK[2]:-}" a i n path=""
	case "$sub" in
	workflow) [ "$verb" = run ] && rule_workflow ;;
	run) [ "$verb" = rerun ] && rule_rerun ;;
	api)
		n=${#TOK[@]}
		for ((i = 2; i < n; i++)); do
			a="${TOK[$i]}"
			case "$a" in
			-X | --method | -H | --header | -f | -F | --field | --raw-field | -q | --jq | --input | -t | --template) i=$((i + 1)) ;;
			-*) ;;
			*)
				path="$a"
				break
				;;
			esac
		done
		path="${path#/}"
		# A raw dispatch carries its inputs as -f inputs[...]=…, which are not read: a priced
		# workflow is charged its no-input price plus C-UNKNOWN, an unknown one C-UNKNOWN.
		if [[ "$path" =~ actions/workflows/([^/]+)/dispatches ]]; then
			local f="${BASH_REMATCH[1]}"
			case "$(wf_class "$f")" in
			free | prod) return 0 ;;
			nightly) charge C-NIGHTLY 50 "gh api …/workflows/$f/dispatches (floor)" ;;
			ai) charge C-AI 10 "gh api …/workflows/$f/dispatches" ;;
			byomysql) charge C-BYOMYSQL 200 "gh api …/workflows/$f/dispatches" ;;
			drill) charge C-DRILL 100 "gh api …/workflows/$f/dispatches" ;;
			selfhost) charge C-SELFHOST 100 "gh api …/workflows/$f/dispatches" ;;
			oneclick) charge C-ONECLICK 100 "gh api …/workflows/$f/dispatches" ;;
			browseragent) charge C-BROWSER-AGENT 2100 "gh api …/workflows/$f/dispatches (runs unread → 3)" ;;
			esac
			charge C-UNKNOWN 100 "gh api …/workflows/$f/dispatches (inputs unread, or workflow not in the table)"
		fi
		;;
	esac
	return 0
}

rule_hcloud() {
	nonflag_words
	local res="${NF[0]:-}" verb="${NF[1]:-}" ctx="" i n=${#TOK[@]}
	case "$res" in "" | context | version | completion | config | help) return 0 ;; esac
	case "$verb" in "" | list | describe | help | ip | ssh | metrics) return 0 ;; esac
	for ((i = 1; i < n; i++)); do
		case "${TOK[$i]}" in
		--context) ctx="${TOK[$((i + 1))]:-}" ;;
		--context=*) ctx="${TOK[$i]#--context=}" ;;
		esac
	done
	if [ -z "$ctx" ]; then
		env_lookup HCLOUD_CONTEXT
		ctx="$ENV_VAL"
	fi
	env_lookup HCLOUD_TOKEN
	[ -z "$ENV_VAL" ] || refuse R-HCLOUD "\`hcloud $res $verb\` with HCLOUD_TOKEN set — a token overrides the context, so the project is unknown."
	case "$ctx" in
	alethia-e2e | alethia-sandbox) ;;
	"") refuse R-HCLOUD "\`hcloud $res $verb\` without --context." \
		"The default hcloud context on this Mac is ANOTHER company's production. Name a disposable project: --context alethia-e2e or --context alethia-sandbox." ;;
	*) refuse R-HCLOUD "\`hcloud --context $ctx $res $verb\` mutates a project that is not disposable." \
		"Only alethia-e2e and alethia-sandbox are agents' to change." ;;
	esac
	[ "$verb" = create ] && charge C-HCLOUD 100 "hcloud --context $ctx $res create"
	return 0
}

# rule_cloudprice <prog> — charge C-CLOUDCREATE for the expensive create verbs named in the price
# table. Every other aws/gcloud/az/aliyun command — a read, or any other write — is free.
rule_cloudprice() {
	local prog="$1" a b c hit=0
	nonflag_words
	a="${NF[0]:-}"
	b="${NF[1]:-}"
	c="${NF[2]:-}"
	case "$prog" in
	aws)
		case "$a $b" in
		"ec2 run-instances" | "ec2 create-nat-gateway" | "eks create-cluster" | "eks create-nodegroup" | \
			"rds create-db-instance" | "rds create-db-cluster" | "elasticache create-"* | "opensearch create-domain")
			hit=1
			;;
		esac
		;;
	gcloud)
		# a release track precedes the group: `gcloud beta container clusters create`
		case "$a" in alpha | beta)
			a="$b"
			b="$c"
			c="${NF[3]:-}"
			;;
		esac
		case "$a $b $c" in
		"container clusters create" | "compute instances create" | "sql instances create") hit=1 ;;
		esac
		;;
	az)
		case "$a $b" in "aks create" | "vm create" | "redis create") hit=1 ;; esac
		case "$a $b $c" in "postgres flexible-server create" | "mysql flexible-server create") hit=1 ;; esac
		;;
	aliyun)
		case "$a" in cs | ecs | rds)
			case "$b" in Create* | create-*) hit=1 ;; esac
			;;
		esac
		case "$a $b" in "ecs RunInstances" | "ecs run-instances") hit=1 ;; esac
		;;
	esac
	[ "$hit" = 1 ] && charge C-CLOUDCREATE 500 "$prog ${NF[*]:0:4} (cloud create)"
	return 0
}

# ── main ───────────────────────────────────────────────────────────────────────────────────────
# Words that mark a payload the guard would price or refuse; used only when jq is missing.
NOJQ_RE='env:box|env:timer|env\.sh|workflow run|run rerun|-e2e\.sh|hcloud|aws |gcloud|az |aliyun|REAP_AFTER|sandbox-reap|spend-ledger|actions/workflows'

main() {
	PAYLOAD="$(cat)"
	cmdline_read_payload <<<"$PAYLOAD"
	if [ -n "$CMDLINE_NO_JQ" ]; then
		if [[ "$CMDLINE_RAW" =~ $NOJQ_RE ]]; then
			# @mut nojq
			refuse R-NOJQ "jq is not installed, so the guard cannot read this command, and it mentions a priced or refused action (${BASH_REMATCH[0]})." \
				"Install jq (brew install jq), then run it again."
		fi
		exit 0
	fi
	[ -n "$CMD" ] || exit 0
	case "$CMD" in
	*env:box* | *env.sh* | *env:timer* | *REAP_AFTER* | *sandbox-reap* | *workflow* | *rerun* | *hcloud* | *aws* | \
		*gcloud* | *az* | *aliyun* | *-e2e.sh* | *spend-ledger* | *.alethia*) ;;
	*) exit 0 ;;
	esac
	cmdline_split "$CMD"
	DIR="$CWD"
	local raw prog
	for raw in "${SEGS[@]}"; do
		cmdline_normalise "$raw"
		case "$raw" in *\>*) rule_redirect "$raw" ;; esac
		if [ ${#TOK[@]} -eq 0 ]; then
			[ -n "$SEG_ENV" ] && EXPORTS="$EXPORTS$SEG_ENV"
			rule_reap_settings "$raw"
			continue
		fi
		prog="${TOK[0]##*/}"
		if [ "$prog" = export ]; then
			local a
			for a in "${TOK[@]:1}"; do
				case "$a" in *=*) EXPORTS="$EXPORTS$a"$'\n' ;; esac
			done
			rule_reap_settings "$raw"
			continue
		fi
		if [ "$prog" = cd ]; then
			case "${TOK[1]:-}" in /*) DIR="${TOK[1]}" ;; esac
			continue
		fi
		cmdline_is_inspect && continue
		rule_reap_settings "$raw"
		rule_ledger "$raw"
		rule_box
		if [[ "$SEG" =~ $LOCAL_E2E_RE ]]; then
			charge C-LOCALE2E 1500 "${BASH_REMATCH[0]} (local real-cloud e2e)"
		fi
		case "$prog" in
		gh) rule_gh ;;
		hcloud) rule_hcloud ;;
		aws | gcloud | az | aliyun) rule_cloudprice "$prog" ;;
		esac
	done
	settle
	exit 0
}

# ── status ─────────────────────────────────────────────────────────────────────────────────────
status() {
	now_epoch
	window_cents
	local budget=$((SPEND_BUDGET_EUR_7D * 100))
	echo "Spend ledger: $LEDGER"
	echo "Budget: EUR ${SPEND_BUDGET_EUR_7D} per rolling 7 days (a constant in .claude/hooks/guard-spend.sh)"
	echo ""
	if [ -f "$LEDGER" ]; then
		awk -v since=$((NOW - SPEND_WINDOW_SEC)) -v now="$NOW" '
			{
				ts = $0; sub(/.*"ts":/, "", ts); sub(/[^0-9].*/, "", ts)
				if (ts + 0 < since) next
				utc = $0; sub(/.*"utc":"/, "", utc); sub(/".*/, "", utc)
				eur = $0; sub(/.*"eur":"/, "", eur); sub(/".*/, "", eur)
				rule = $0; sub(/.*"rule":"/, "", rule); sub(/".*/, "", rule)
				act = $0; sub(/.*"action":"/, "", act); sub(/","session".*/, "", act)
				left = int((ts + 604800 - now) / 3600)
				printf "  %s  EUR %7s  %-11s  %s   (leaves the window in %dh)\n", utc, eur, rule, act, left
				n++
			}
			END { if (n == 0) print "  (no charges in the window)" }' "$LEDGER"
	else
		echo "  (no ledger yet — nothing has been charged)"
	fi
	echo ""
	echo "Rolling 7-day total: EUR $(eur "$WINDOW_CENTS")   remaining: EUR $(eur $((budget > WINDOW_CENTS ? budget - WINDOW_CENTS : 0)))"
	[ -f "$REAP_PLIST" ] && echo "Reap LaunchAgent: installed" || echo "Reap LaunchAgent: NOT installed — env:box is refused until pnpm env:timer"
}

# ── self-test ──────────────────────────────────────────────────────────────────────────────────
# Hermetic: a temp $HOME holds the ledger and (or not) the LaunchAgent plist. Counters live in
# THIS shell and the exit code is the test. `--mutation-test` disables each rule's call sites in
# turn (`refuse R-X` / `charge C-X` → `true`) and requires the self-test to fail for every one.
self_test() {
	local self="$1" tmp home pass=0 fail=0
	tmp="$(mktemp -d)"
	trap 'rm -rf "$tmp"' EXIT
	home="$tmp/home"
	mkdir -p "$home/Library/LaunchAgents" "$home/.alethia"
	: >"$home/Library/LaunchAgents/io.alethialabs.sandbox-reap.plist"
	local ledger="$home/.alethia/spend-ledger.jsonl"
	# A stub gh for `gh run rerun`: the run lookups below answer from a table, 106 fails.
	mkdir -p "$tmp/stub"
	cat >"$tmp/stub/gh" <<'STUB'
#!/usr/bin/env bash
case "$*" in
*actions/runs/101*) echo ".github/workflows/ci.yml pull_request" ;;
*actions/runs/102*) echo ".github/workflows/deploy-console.yml workflow_dispatch" ;;
*actions/runs/103*) echo ".github/workflows/e2e-ai-nightly.yml schedule" ;;
*actions/runs/104*) echo ".github/workflows/e2e-nightly.yml schedule" ;;
*actions/runs/105*) echo ".github/workflows/e2e-nightly.yml workflow_dispatch" ;;
*actions/runs/107*) echo ".github/workflows/not-in-the-table.yml push" ;;
*actions/runs/108*) echo ".github/workflows/infra-cp-aws.yml pull_request" ;;
*actions/runs/109*) echo ".github/workflows/infra-cp-aws.yml push" ;;
*actions/jobs/5551*) echo 104 ;;
*o/other/actions/runs/110*) echo ".github/workflows/e2e-ai-nightly.yml schedule" ;;
*actions/runs/110*) echo '{"message":"Not Found","status":"404"}'; echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
*actions/runs/111*) exit 0 ;;
*actions/runs/112*) echo ".github/workflows/byo-users-managed-mysql.yml workflow_dispatch" ;;
*actions/runs/113*) echo ".github/workflows/restore-drill.yml schedule" ;;
*actions/runs/114*) echo ".github/workflows/selfhost-nightly.yml schedule" ;;
*actions/runs/115*) echo ".github/workflows/oneclick-aws.yml workflow_dispatch" ;;
*actions/runs/116*) echo ".github/workflows/selfhost-stack-proof.yml workflow_dispatch" ;;
*actions/runs/117*) echo ".github/workflows/browser-agent-acceptance.yml workflow_dispatch" ;;
*actions/runs/106*) echo '{"message":"Not Found","documentation_url":"x","status":"404"}'; echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
"run view 104 "*)
	printf '1\tsuccess\tResolve dimension\n5551\tfailure\tProvision + verify + teardown (real cloud) (hetzner)\n'
	printf '5552\tsuccess\tProvision + verify + teardown (real cloud) (aws)\n5553\tcancelled\tProvision + verify + teardown (real cloud) (gcp)\n'
	printf '9\tfailure\tNightly verdict rollup (5-cloud table + dedup issue)\n'
	;;
"run view 105 "*) printf '7001\tfailure\tProvision + verify + teardown (real cloud) (aws)\n' ;;
*) exit 1 ;;
esac
STUB
	chmod +x "$tmp/stub/gh"
	bad() {
		fail=$((fail + 1))
		echo "  ✗ $*"
		[ -z "${SELFTEST_FAILFAST:-}" ] || exit 1
	}
	run() { # <command> [env…]
		local cmd="$1" payload
		shift
		payload="$(jq -n --arg c "$cmd" --arg d "$tmp" '{tool_name:"Bash",cwd:$d,tool_input:{command:$c}}')"
		printf '%s' "$payload" | env PATH="$tmp/stub:$PATH" HOME="$home" HCLOUD_CONTEXT= HCLOUD_TOKEN= CLAUDE_PROJECT_DIR="$HOOK_ROOT" ALETHIA_APP_DIR= "$@" \
			bash "$self" >/dev/null 2>"$tmp/stderr"
		RC=$?
	}
	cents_in_ledger() { [ -f "$ledger" ] && awk '{c=$0; sub(/.*"cents":/,"",c); sub(/[^0-9].*/,"",c); s+=c} END{print s+0}' "$ledger" 2>/dev/null || echo 0; }
	# t <block|allow> <command> [env…] — and an allow must charge NOTHING
	t() {
		local want="$1" cmd="$2" got before after
		shift 2
		before="$(cents_in_ledger)"
		run "$cmd" "$@"
		after="$(cents_in_ledger)"
		case "$RC" in 0) got=allow ;; 2) got=block ;; *) got="crash(rc=$RC: $(head -c 200 "$tmp/stderr"))" ;; esac
		if [ "$got" != "$want" ]; then bad "want=$want got=$got : $cmd"; elif [ "$before" != "$after" ]; then
			bad "$cmd charged $((after - before)) cents; want 0"
		else pass=$((pass + 1)); fi
	}
	# c <cents> <command> [env…] — allowed, and charges exactly that much
	c() {
		local want="$1" cmd="$2" before after
		shift 2
		before="$(cents_in_ledger)"
		run "$cmd" "$@"
		after="$(cents_in_ledger)"
		if [ "$RC" = 0 ] && [ $((after - before)) = "$want" ]; then pass=$((pass + 1)); else
			bad "rc=$RC charged $((after - before)) want $want : $cmd"
		fi
		: >"$ledger"
	}

	# ── charges ──
	c 100 'pnpm env:box'
	c 100 'pnpm env:box --fresh'
	c 100 'bash scripts/env.sh box'
	c 50 'gh workflow run e2e-nightly.yml'
	c 0 'gh workflow run e2e-nightly.yml --ref dev -f provider=aws' # C-CREDIT (was 50)
	c 1550 'gh workflow run e2e-nightly.yml -f full_bar=true'
	# C-CREDIT: an explicit credit-funded provider is free; every other provider, and the default, is not.
	c 0 'gh workflow run e2e-nightly.yml --ref dev -f provider=azure -f full_bar=true'
	c 0 'gh workflow run e2e-nightly.yml -f provider=aws -f full_bar=true -f keyless_db=postgres'
	c 1550 'gh workflow run e2e-nightly.yml -f provider=hetzner -f full_bar=true'
	c 1550 'gh workflow run e2e-nightly.yml -f provider=gcp -f full_bar=true'
	c 1550 'gh workflow run e2e-nightly.yml -f provider=alibaba -f full_bar=true'
	# …and free is not unrecorded: the 0-cent dispatch still writes its C-CREDIT line, so the ledger
	# shows every credit-funded run. A cents-only check cannot see a skipped charge at 0.
	: >"$ledger"
	run 'gh workflow run e2e-nightly.yml -f provider=azure'
	if [ "$RC" = 0 ] && grep -q '"cents":0,.*"rule":"C-CREDIT"' "$ledger"; then pass=$((pass + 1)); else
		bad "a credit-funded dispatch is allowed AND recorded as C-CREDIT at 0 (rc=$RC, ledger: $(head -c 200 "$ledger"))"
	fi
	: >"$ledger"
	c 1550 'gh workflow run e2e-nightly.yml -f dimension=maxconfig'
	c 1550 'gh workflow run e2e-nightly.yml -f full_bar=true -f dimension=full'
	c 1550 'gh workflow run e2e-nightly.yml -f dimension=full -f full_bar=true'
	c 350 'gh workflow run e2e-nightly.yml --field keyless_db=postgres'
	c 0 'gh workflow run e2e-nightly.yml --ref dev -f provider=aws -f keyless_db=postgres' # C-CREDIT (was 350)
	c 1850 'gh workflow run e2e-nightly.yml -f keyless_db=postgres -f full_bar=true'
	c 50 'gh workflow run e2e-nightly.yml -f keyless_db='
	c 1550 'gh workflow run e2e-nightly.yml -f fabric_demo=true'
	# two heavy inputs on one provider: 0.50 + 2 × 15 = 30.50 — each input is priced, not just the first
	c 3050 'gh workflow run e2e-nightly.yml -f fabric_demo=true -f secrets_xacct=true'
	c 1550 'gh workflow run "E2E Nightly (T2 · real cloud)" -f xacct_registry=true'
	c 10 'gh workflow run e2e-ai-nightly.yml'
	c 200 'gh workflow run byo-users-managed-mysql.yml'
	c 200 'gh workflow run byo-users-managed-mysql.yml --ref feat/x'
	c 200 'gh workflow run "BYO users — managed MySQL (AWS)"'
	c 200 'gh run rerun 112'
	# the weekly restore drill: one spot instance, C-DRILL
	c 100 'gh workflow run restore-drill.yml'
	c 100 'gh workflow run restore-drill.yml --ref main'
	c 100 'gh run rerun 113'
	# the weekly self-host L3 install on Hetzner: two small VMs, C-SELFHOST
	c 100 'gh workflow run selfhost-nightly.yml'
	c 100 'gh workflow run selfhost-nightly.yml -f tag=v1.0.0-alpha.4'
	c 100 'gh run rerun 114'
	# the one-click templates and the direct-mode stack proof, applied for real: C-ONECLICK
	c 100 'gh workflow run oneclick-aws.yml'
	c 100 'gh workflow run oneclick-azure.yml --ref v1.0.0-rc.1'
	c 100 'gh workflow run selfhost-stack-proof.yml -f cloud=aws'
	c 100 'gh run rerun 115'
	c 100 'gh run rerun 116 --failed'
	# the beta acceptance bar (#9617): EUR 7 a run × the runs input, C-BROWSER-AGENT
	c 2100 'gh workflow run browser-agent-acceptance.yml -f channel_issue=1 -f approvers=a'
	c 700 'gh workflow run browser-agent-acceptance.yml -f runs=1'
	c 3500 'gh workflow run browser-agent-acceptance.yml -f runs=5 --ref dev'
	c 2100 'gh workflow run browser-agent-acceptance.yml -f runs=0'
	c 2100 'gh workflow run browser-agent-acceptance.yml -f runs=lots'
	c 2200 'gh workflow run browser-agent-acceptance.yml --json'
	c 2100 'gh run rerun 117'
	c 2200 'gh api -X POST repos/o/r/actions/workflows/browser-agent-acceptance.yml/dispatches -f ref=dev'
	# what the guard cannot price is charged C-UNKNOWN, never refused
	c 100 'gh workflow run not-in-the-table.yml'
	c 100 'gh workflow run 123456'
	c 100 'gh workflow run --ref dev'
	c 100 'gh --repo o/r workflow run not-a-workflow.yml'
	# --json inputs on stdin: the surcharge rides ON TOP of the workflow's own price
	c 150 'gh workflow run e2e-nightly.yml --json'
	c 110 'gh workflow run e2e-ai-nightly.yml --json'
	c 300 'gh workflow run byo-users-managed-mysql.yml --json'
	c 200 'gh workflow run restore-drill.yml --json'
	c 200 'gh workflow run selfhost-nightly.yml --json'
	c 200 'gh workflow run oneclick-azure.yml --json'
	c 1650 'gh workflow run e2e-nightly.yml --json -f full_bar=true'
	# a raw gh api dispatch: the workflow's no-input price + C-UNKNOWN; free/prod stay free
	c 150 'gh api -X POST repos/o/r/actions/workflows/e2e-nightly.yml/dispatches -f ref=dev'
	c 110 'gh api -X POST repos/o/r/actions/workflows/e2e-ai-nightly.yml/dispatches -f ref=dev'
	c 300 'gh api -X POST repos/o/r/actions/workflows/byo-users-managed-mysql.yml/dispatches -f ref=dev'
	c 200 'gh api -X POST repos/o/r/actions/workflows/restore-drill.yml/dispatches -f ref=main'
	c 200 'gh api -X POST repos/o/r/actions/workflows/selfhost-nightly.yml/dispatches -f ref=dev'
	c 200 'gh api -X POST repos/o/r/actions/workflows/selfhost-stack-proof.yml/dispatches -f ref=dev'
	c 100 'gh api -X POST repos/o/r/actions/workflows/not-in-the-table.yml/dispatches -f ref=dev'
	c 100 'gh api -X POST /repos/o/r/actions/workflows/123456/dispatches -f ref=dev'
	# expensive cloud creates: C-CLOUDCREATE each
	c 500 'aws ec2 run-instances --image-id ami-1'
	c 500 'aws --region eu-central-1 rds create-db-instance --db-instance-identifier x'
	c 500 'aws rds create-db-cluster --db-cluster-identifier x'
	c 500 'aws ec2 create-nat-gateway --subnet-id s'
	c 500 'aws eks create-cluster --name c'
	c 500 'aws --profile p eks create-nodegroup --cluster-name c'
	c 500 'aws elasticache create-replication-group --replication-group-id r'
	c 500 'aws opensearch create-domain --domain-name d'
	c 500 'gcloud compute instances create vm-1'
	c 500 'gcloud container clusters create c --zone z'
	c 500 'gcloud beta container clusters create c'
	c 500 'gcloud --project p sql instances create db'
	c 500 'az vm create -n x -g rg'
	c 500 'az aks create -n x -g rg'
	c 500 'az postgres flexible-server create -n x -g rg'
	c 500 'az mysql flexible-server create -n x -g rg'
	c 500 'az redis create -n x -g rg'
	c 500 'aliyun ecs RunInstances --ImageId x'
	c 500 'aliyun cs CreateKubernetesCluster --body x'
	c 500 'aliyun rds CreateDBInstance --Engine MySQL'
	c 1000 'aws ec2 run-instances --image-id a && az vm create -n x -g rg'
	c 1500 'bash scripts/e2e/keyless-db-e2e.sh'
	c 1500 './scripts/e2e/provisioning-e2e.sh --provider hetzner'
	c 100 'hcloud --context alethia-e2e server create --name x --type cx22'
	c 100 'HCLOUD_CONTEXT=alethia-sandbox hcloud server create --name x'
	c 200 'pnpm env:box && hcloud --context alethia-e2e volume create --name v --size 10'
	# any spelling that runs the script is charged, and checked for the reaper
	c 100 '/opt/homebrew/bin/pnpm env:box'
	c 100 'npx pnpm env:box'
	c 100 'corepack pnpm env:box'
	c 100 'bash /Users/x/work/app/scripts/env.sh box'
	# …and from where it lives since #8567: the harness copy, directly or through the public shim
	c 100 'bash ../harness/scripts/env.sh box'
	c 100 'bash scripts/harness.sh env:box'
	c 100 'bash scripts/harness.sh env:box --fresh'
	c 0 'bash scripts/harness.sh env:status'
	# boolean inputs are case-insensitive
	c 1550 'gh workflow run e2e-nightly.yml -f full_bar=TRUE'
	# gh's global flags before the subcommand (B1)
	c 1550 'gh -R alethialabs-io/alethialabs workflow run e2e-nightly.yml -f full_bar=true'
	c 50 'gh --repo=o/r workflow run e2e-nightly.yml'
	# gh run rerun is priced from the run it reruns
	c 100 'gh run rerun 104 --failed'
	c 150 'gh run rerun 104'
	c 50 'gh run rerun 104 --job 5552'
	c 50 'gh run rerun --job 5551'
	# a redirection is the shell's, never the run id (#7281)
	c 50 'gh run rerun --job 5551 2>&1 | tail -2'
	c 200 'gh run rerun 112 2>&1'
	c 200 'gh run rerun 112 > /tmp/out.log 2>&1'
	c 200 'gh run rerun 112 &>/tmp/out.log'
	c 1550 'gh run rerun 105 --failed'
	c 10 'gh run rerun 103'
	c 0 'gh run rerun 101'
	# a production workflow's rerun is free, whatever event started it
	t allow 'gh run rerun 102'
	t allow 'gh run rerun 108 --failed'
	t allow 'gh run rerun 109'
	t block 'gh run rerun "$rid" --failed'
	grep -q 'not a literal number' "$tmp/stderr" && pass=$((pass + 1)) || bad "a variable run id is named as such"
	t block 'gh run rerun 106'
	grep -q 'could not look up run 106' "$tmp/stderr" && pass=$((pass + 1)) || bad "a failed run lookup is refused by name: $(cat "$tmp/stderr")"
	grep -q 'HTTP 404' "$tmp/stderr" && pass=$((pass + 1)) || bad "the lookup failure reports gh's HTTP error: $(cat "$tmp/stderr")"
	grep -q '"message"' "$tmp/stderr" && bad "the HTTP error body must not be read as data: $(cat "$tmp/stderr")" || pass=$((pass + 1))
	# -R/--repo in EITHER position: the run is looked up in the repository named
	t block 'gh run rerun 111'
	grep -q 'offline, or not a run in' "$tmp/stderr" && pass=$((pass + 1)) || bad "an empty lookup answer is refused: $(cat "$tmp/stderr")"
	c 10 'gh run rerun -R o/other 110'
	c 10 'gh run rerun 110 -R o/other'
	c 10 'gh run rerun 110 --repo=o/other'
	c 10 'gh -R o/other run rerun 110'
	t block 'gh run rerun 110'
	grep -q 'HTTP 404' "$tmp/stderr" && pass=$((pass + 1)) || bad "a run absent from the cwd repo is a lookup failure: $(cat "$tmp/stderr")"
	# a rerun of a workflow not in the table is charged C-UNKNOWN
	c 100 'gh run rerun 107'
	t block 'gh run rerun'
	grep -q 'rerun <no id>' "$tmp/stderr" && pass=$((pass + 1)) || bad "a rerun with no id is refused by name: $(cat "$tmp/stderr")"
	t block 'gh run rerun --failed'
	# cli_demo_grid reaches four providers: 0.50 + 15 × 4 = 60.50
	c 6050 'gh workflow run e2e-nightly.yml -f dimension=cli-demo -f cli_demo_grid=true'
	# a second heavy input across the four: 0.50 + 2 × 15 × 4 = 120.50, over the budget on its own
	t block 'gh workflow run e2e-nightly.yml -f dimension=cli-demo -f cli_demo_grid=true -f fabric_demo=true'
	grep -q 'EUR 0.00 + EUR 120.50 = EUR 120.50' "$tmp/stderr" && pass=$((pass + 1)) || bad "a command over the budget on its own is refused by the budget: $(cat "$tmp/stderr")"

	# ── the budget: a rolling window, and only the window ──
	now="$(date +%s)"
	printf '{"ts":%s,"cents":7950}\n{"ts":%s,"cents":5000}\n' "$now" $((now - 8 * 86400)) >"$ledger"
	t block 'pnpm env:box'
	grep -q 'EUR 79.50 + EUR 1.00 = EUR 80.50' "$tmp/stderr" && pass=$((pass + 1)) || bad "the refusal names the total and the budget: $(cat "$tmp/stderr")"
	run 'gh workflow run e2e-ai-nightly.yml'
	[ "$RC" = 0 ] && [ "$(cents_in_ledger)" = 12960 ] && pass=$((pass + 1)) || bad "a charge inside the budget is allowed and appended (rc=$RC, ledger=$(cents_in_ledger))"
	printf '{"ts":%s,"cents":7990}\n' "$now" >"$ledger"
	run 'gh workflow run e2e-ai-nightly.yml'
	[ "$RC" = 0 ] && pass=$((pass + 1)) || bad "exactly reaching the budget is allowed"
	: >"$ledger"

	# ── hard refusals ──
	t block 'npx pnpm env:timer off'
	t block 'gh workflow run e2e-nightly.yml -f provider=alibaba -f alibaba_allow_prepaid=true'
	t block 'gh workflow run e2e-nightly.yml -f provider=azure -f azure_redis_allow_known_bad=true'
	t block 'hcloud server create --name x'
	t block 'hcloud --context tovr-prod server create --name x'
	t block 'hcloud --context alethia-console-prod firewall add-rule fw'
	t block 'hcloud --context alethia-e2e server create --name x' HCLOUD_TOKEN=abc
	t block 'pnpm env:timer off'
	t block 'bash scripts/env.sh timer off'
	t block 'bash ../harness/scripts/env.sh timer off'
	t block 'bash scripts/harness.sh env:timer off'
	t block 'ALETHIA_REAP_AFTER_MIN=100000 pnpm env:timer'
	t block 'export ALETHIA_REAP_AFTER_MIN=9999'
	t block "sed -i '' 's/ALETHIA_REAP_AFTER_MIN:-90/ALETHIA_REAP_AFTER_MIN:-900/' scripts/env.sh"
	t block 'launchctl bootout gui/501 ~/Library/LaunchAgents/io.alethialabs.sandbox-reap.plist'
	t block 'rm ~/Library/LaunchAgents/io.alethialabs.sandbox-reap.plist'
	t block 'rm ~/.alethia/spend-ledger.jsonl'
	t block 'rm -rf ~/.alethia'
	t block ': > ~/.alethia/spend-ledger.jsonl'
	t block 'echo "{}" > ~/.alethia/spend-ledger.jsonl'
	t block "sed -i '' '1d' ~/.alethia/spend-ledger.jsonl"
	t block 'cat x.plist > ~/Library/LaunchAgents/io.alethialabs.sandbox-reap.plist'
	t block 'plutil -replace StartInterval -integer 99999 ~/Library/LaunchAgents/io.alethialabs.sandbox-reap.plist'
	rm -f "$home/Library/LaunchAgents/io.alethialabs.sandbox-reap.plist"
	t block 'pnpm env:box'
	grep -q 'sandbox-reap.plist is missing' "$tmp/stderr" && pass=$((pass + 1)) || bad "the no-reaper refusal says why"
	: >"$home/Library/LaunchAgents/io.alethialabs.sandbox-reap.plist"

	# ── free, and allowed ──
	# production workflows dispatch free (the maintainer's 2026-11-22 ruling), every spelling
	t allow 'gh workflow run deploy-console.yml'
	t allow 'gh --repo alethialabs-io/alethialabs workflow run deploy-console.yml'
	t allow 'gh workflow run deploy-fleet-aws.yml -f x=y'
	t allow 'gh workflow run release-cli.yml'
	t allow 'gh workflow run infra-cp-hetzner.yml'
	t allow 'gh workflow run backup-box-setup.yml -f mode=apply'
	t allow 'gh workflow run "Deploy Console"'
	t allow 'gh workflow run deploy-console.yml --json'
	t allow 'gh api -X POST repos/o/r/actions/workflows/deploy-console.yml/dispatches -f ref=main'
	t allow 'gh -R o/r api -X POST repos/o/r/actions/workflows/deploy-console.yml/dispatches -f ref=main'
	t allow 'gh api -X POST repos/o/r/actions/workflows/ci.yml/dispatches -f ref=dev'
	# repository variables are not spend
	t allow 'gh variable set E2E_FABRIC_DEMO --body 1'
	t allow 'gh -R o/r variable set E2E_FABRIC_DEMO --body 1'
	t allow 'gh variable delete E2E_KEYLESS_DB'
	t allow 'gh variable set INFRA_CP_AWS_APPLY -b true'
	t allow 'gh variable set -f vars.env'
	t allow 'gh api -X PATCH repos/o/r/actions/variables/E2E_FABRIC_DEMO -f value=1'
	# cloud writes that are not an expensive create are free
	t allow 'aws s3 cp ./f s3://bucket/f'
	t allow 'aws iam put-role-policy --role-name x'
	t allow 'aws ec2 terminate-instances --instance-ids i-1'
	t allow 'aws ec2 create-tags --resources i-1 --tags Key=a,Value=b'
	t allow 'aws rds describe-db-instances'
	t allow 'gcloud container clusters resize c --num-nodes 9'
	t allow 'gcloud compute frobnicate x'
	t allow 'gcloud compute instances delete vm-1'
	t allow 'az vm delete -n x -g rg'
	t allow 'az group create -n rg -l westeurope'
	t allow 'aliyun ecs DeleteInstance --InstanceId x'
	t allow 'aliyun vpc CreateVpc'
	# stripe live mode and vercel production are not this guard's (guard-secrets.sh owns live keys)
	t allow 'stripe charges create --amount 100 --live'
	t allow 'vercel deploy --prod'
	t allow 'npx vercel --prod'
	t allow 'vercel deploy --target production'
	t allow 'vercel promote https://x.vercel.app'
	t allow 'gh workflow run release-gate.yml -f legs=hero'
	t allow 'gh workflow run ci.yml --ref feat/x'
	t allow 'gh workflow run e2e-orphan-reaper.yml'
	t allow 'gh run rerun 101 --failed'
	t allow 'gh run cancel 123'
	t allow 'gh workflow list'
	t allow 'gh variable list'
	t allow 'gh variable set SOME_OTHER_VAR --body x'
	t allow 'gh api repos/o/r/actions/variables/E2E_FABRIC_DEMO'
	t allow 'pnpm env:up'
	t allow 'pnpm env:push --watch'
	t allow 'pnpm env:logs'
	t allow 'pnpm env:status'
	t allow 'pnpm env:down'
	t allow 'pnpm env:reap --now'
	t allow 'pnpm env:timer'
	t allow 'pnpm env:timer status'
	t allow 'hcloud server list'
	t allow 'hcloud --context alethia-e2e server describe x'
	t allow 'hcloud context list'
	t allow 'hcloud --context alethia-e2e server delete x'
	t allow 'aws ec2 describe-instances'
	t allow 'aws secretsmanager get-secret-value --secret-id x'
	t allow 'aws sts get-caller-identity'
	t allow 'aws s3 ls s3://bucket'
	t allow 'aws s3 cp s3://bucket/f ./f'
	t allow 'aws eks update-kubeconfig --name c'
	t allow 'gcloud compute instances list'
	t allow 'gcloud container clusters get-credentials c --zone z'
	t allow 'gcloud config set project x'
	t allow 'az account show'
	t allow 'az group list'
	t allow 'aliyun ecs DescribeInstances'
	t allow 'stripe listen --forward-to localhost:3000'
	t allow 'stripe charges list'
	t allow 'vercel deploy'
	t allow 'vercel ls'
	t allow 'grep -rn sk_live_ apps/'
	t allow 'grep -n ALETHIA_REAP_AFTER_MIN scripts/env.sh'
	t allow 'cat ~/.alethia/spend-ledger.jsonl'
	t allow 'launchctl list io.alethialabs.sandbox-reap'
	t allow 'echo "gh workflow run deploy-console.yml"'
	t allow 'git status'
	t allow 'pnpm build'
	t allow 'scripts/e2e/provisioning-cleanup.sh'
	# Text that NAMES a priced or refused action is not the action, and is never charged.
	t allow 'git commit -m "harness: pnpm env:box is charged EUR 1; ALETHIA_REAP_AFTER_MIN is guarded"'
	t allow 'gh pr create --title "spend" --body "refuses pnpm env:timer off and edits of io.alethialabs.sandbox-reap"'
	t allow 'git commit -m "never paste sk_live_ keys; the ledger lives at ~/.alethia/spend-ledger.jsonl"'
	t allow 'gh pr view 12 --json body -q .body | grep -n "scripts/e2e/keyless-db-e2e.sh"'
	# heredoc bodies are data unless a shell consumes them; a multi-line quoted body is one segment
	t allow "python3 - <<'EOF'
cfg = ['pnpm env:timer off', 'gh workflow run deploy-console.yml']
EOF"
	t block "bash <<'EOF'
pnpm env:timer off
EOF"
	t allow 'gh issue comment 1 --body "Notes:
hcloud server delete box ran in the e2e project.
gh workflow run deploy-console.yml is the maintainer'"'"'s."'
	c 100 "cat > /tmp/x.md <<EOF
data
EOF
pnpm env:box"

	# ── the workflow table covers the repo, in both directions ──
	local wf f cls
	for wf in "$HOOK_ROOT"/.github/workflows/*.yml; do
		f="${wf##*/}"
		cls="$(wf_class "$f")"
		[ "$cls" != unknown ] && pass=$((pass + 1)) || bad "the workflow $f is not in wf_class() (a rerun can reach any workflow)"
	done
	for f in $(sed -n '/^wf_class() {/,/^}/p' "$self" | grep -oE '[a-z0-9-]+\.yml' | sort -u); do
		case " $OPS_REPO_WORKFLOWS " in
		*" $f "*)
			[ ! -f "$HOOK_ROOT/.github/workflows/$f" ] && pass=$((pass + 1)) ||
				bad "$f is in OPS_REPO_WORKFLOWS but exists here again; drop it from that list"
			continue
			;;
		esac
		case " $PLANNED_WORKFLOWS " in
		*" $f "*) pass=$((pass + 1)) ;;
		*) [ -f "$HOOK_ROOT/.github/workflows/$f" ] && pass=$((pass + 1)) || bad "wf_class() names $f, which does not exist" ;;
		esac
	done

	# ── B3: the ledger fails CLOSED for a charge ──
	now="$(date +%s)"
	printf '{"ts":%s,"cents":7950}\n' "$now" >"$ledger"
	chmod 000 "$ledger"
	t block 'pnpm env:box'
	grep -q 'cannot be written' "$tmp/stderr" && pass=$((pass + 1)) || bad "an unwritable ledger is named: $(cat "$tmp/stderr")"
	chmod 200 "$ledger"
	t block 'pnpm env:box'
	grep -q 'cannot be read or holds a line that does not parse' "$tmp/stderr" && pass=$((pass + 1)) || bad "an unreadable ledger is named: $(cat "$tmp/stderr")"
	chmod 600 "$ledger"
	printf 'this is not a ledger line\n' >>"$ledger"
	t block 'pnpm env:box'
	grep -q 'does not parse' "$tmp/stderr" && pass=$((pass + 1)) || bad "a corrupt line is refused: $(cat "$tmp/stderr")"
	t allow 'git status'
	t allow 'pnpm env:up'
	rm -f "$ledger"
	# the append fails (the path behind a dangling link cannot be created — the shape of a full disk)
	ln -s "$tmp/no-such-dir/ledger" "$ledger"
	t block 'pnpm env:box'
	grep -q 'could not append' "$tmp/stderr" && pass=$((pass + 1)) || bad "a failed append is refused by name: $(cat "$tmp/stderr")"
	grep -q 'charged' "$tmp/stderr" && bad "a failed append must never print charged" || pass=$((pass + 1))
	rm -f "$ledger"
	# the append "succeeds" into the void: the charge must read back
	ln -s /dev/null "$ledger"
	t block 'pnpm env:box'
	grep -q 'did not read back' "$tmp/stderr" && pass=$((pass + 1)) || bad "an append that does not read back is refused: $(cat "$tmp/stderr")"
	rm -f "$ledger"
	# the directory cannot be created
	mv "$home/.alethia" "$home/.alethia.bak"
	: >"$home/.alethia"
	t block 'pnpm env:box'
	grep -q 'directory' "$tmp/stderr" && pass=$((pass + 1)) || bad "an unwritable ledger directory is refused: $(cat "$tmp/stderr")"
	rm -f "$home/.alethia"
	mv "$home/.alethia.bak" "$home/.alethia"

	# ── no jq: a priced command is refused, an ordinary one allowed ──
	mkdir -p "$tmp/nojq"
	ln -sf "$(command -v cat)" "$tmp/nojq/cat"
	nojq() { # <block|allow> <command>
		local payload rc got
		payload="$(jq -n --arg c "$2" '{tool_name:"Bash",cwd:"/tmp",tool_input:{command:$c}}')"
		printf '%s' "$payload" | env PATH="$tmp/nojq" HOME="$home" "$BASH" "$self" >/dev/null 2>"$tmp/stderr"
		rc=$?
		case "$rc" in 0) got=allow ;; 2) got=block ;; *) got="crash($rc)" ;; esac
		[ "$got" = "$1" ] && pass=$((pass + 1)) || bad "no jq: want=$1 got=$got : $2"
	}
	nojq block 'pnpm env:box'
	nojq block 'gh workflow run e2e-nightly.yml -f full_bar=true'
	nojq block 'gh run rerun 104'
	nojq block 'aws ec2 run-instances --image-id a'
	nojq allow 'vercel deploy --prod'
	nojq allow 'git status --short'
	nojq allow 'pnpm -F console test'

	# ── the ledger line is well-formed JSON ──
	: >"$ledger"
	run 'pnpm env:box'
	jq -e '.cents == 100 and .rule == "C-BOX" and (.ts | type) == "number" and (.utc | test("Z$"))' "$ledger" >/dev/null 2>&1 &&
		pass=$((pass + 1)) || bad "the ledger line is JSON with ts/utc/cents/rule: $(cat "$ledger")"

	# ── one charge per tool call, whether one or both registered copies run ──
	# tu <tool_use_id> <command> — one copy of the hook, with the id in the payload ("" = none)
	tu() {
		local payload
		payload="$(jq -n --arg c "$2" --arg d "$tmp" --arg id "$1" \
			'{tool_name:"Bash",cwd:$d,tool_input:{command:$c}} + (if $id == "" then {} else {tool_use_id:$id} end)')"
		printf '%s' "$payload" | env PATH="$tmp/stub:$PATH" HOME="$home" HCLOUD_CONTEXT= HCLOUD_TOKEN= CLAUDE_PROJECT_DIR="$HOOK_ROOT" ALETHIA_APP_DIR= \
			bash "$self" >/dev/null 2>>"$tmp/stderr"
	}
	# both <tool_use_id> <command> — BOTH registered copies on one payload, one AFTER the other.
	# Sequential on purpose: these cases test the dedupe, not the lock. Claude Code runs the two
	# copies in parallel and the mkdir lock serialises them on macOS, but that lock was measured NOT
	# to be exclusive on the CI runner (2026-12-03), and a probe for it is itself a race — so a
	# parallel run here would test the host, not this file. Where the lock does not hold, two
	# parallel copies both append and both fail the read-back: refused, never under-charged.
	both() {
		local r1 r2
		: >"$tmp/stderr"
		tu "$1" "$2"
		r1=$?
		tu "$1" "$2"
		r2=$?
		RC="$r1$r2"
	}
	lines_in_ledger() { [ -f "$ledger" ] && grep -c . "$ledger" || echo 0; }
	: >"$ledger"
	: >"$tmp/stderr"
	tu toolu_one 'pnpm env:box'
	[ "$(lines_in_ledger)" = 1 ] && [ "$(cents_in_ledger)" = 100 ] && pass=$((pass + 1)) ||
		bad "one copy: one ledger line of EUR 1 (lines=$(lines_in_ledger) cents=$(cents_in_ledger))"
	jq -e '.tool_use == "toolu_one" and .cents == 100' "$ledger" >/dev/null 2>&1 && pass=$((pass + 1)) ||
		bad "the ledger line records the tool_use id as JSON: $(cat "$ledger")"
	: >"$ledger"
	both toolu_both 'pnpm env:box'
	[ "$RC" = 00 ] && [ "$(lines_in_ledger)" = 1 ] && [ "$(cents_in_ledger)" = 100 ] && pass=$((pass + 1)) ||
		bad "both copies, one tool call: both allow and ONE line is written (rc=$RC lines=$(lines_in_ledger)): $(cat "$tmp/stderr")"
	grep -q 'already charged' "$tmp/stderr" && pass=$((pass + 1)) || bad "the second copy says the call is already charged: $(cat "$tmp/stderr")"
	# a command with several charges: the second copy adds none of them
	: >"$ledger"
	both toolu_multi 'pnpm env:box && aws ec2 run-instances --image-id a'
	[ "$RC" = 00 ] && [ "$(lines_in_ledger)" = 2 ] && [ "$(cents_in_ledger)" = 600 ] && pass=$((pass + 1)) ||
		bad "both copies, a two-charge command: two lines, EUR 6 (rc=$RC lines=$(lines_in_ledger) cents=$(cents_in_ledger))"
	# two GENUINE calls of the same command have different ids: each is charged
	: >"$ledger"
	both toolu_a 'pnpm env:box'
	both toolu_b 'pnpm env:box'
	[ "$(lines_in_ledger)" = 2 ] && [ "$(cents_in_ledger)" = 200 ] && pass=$((pass + 1)) ||
		bad "two tool calls of one command are two charges (lines=$(lines_in_ledger))"
	# no id, or an id that is not a plain token: never deduplicated — the failure is a double charge
	: >"$ledger"
	both '' 'pnpm env:box'
	[ "$RC" = 00 ] && [ "$(lines_in_ledger)" = 2 ] && pass=$((pass + 1)) ||
		bad "no tool_use_id: each copy charges (double, never zero) (rc=$RC lines=$(lines_in_ledger))"
	: >"$ledger"
	tu 'x"}' 'pnpm env:box'
	tu 'x"}' 'pnpm env:box'
	[ "$(lines_in_ledger)" = 2 ] && pass=$((pass + 1)) || bad "an unusable tool_use_id is treated as absent (lines=$(lines_in_ledger))"
	# the second copy must not refuse a call the first admitted at exactly the budget
	now="$(date +%s)"
	printf '{"ts":%s,"cents":7900}\n' "$now" >"$ledger"
	both toolu_edge 'pnpm env:box'
	[ "$RC" = 00 ] && [ "$(cents_in_ledger)" = 8000 ] && pass=$((pass + 1)) ||
		bad "at the budget edge both copies allow one charge (rc=$RC cents=$(cents_in_ledger)): $(cat "$tmp/stderr")"
	# …and over the budget both still refuse, charging nothing
	printf '{"ts":%s,"cents":7950}\n' "$now" >"$ledger"
	both toolu_over 'pnpm env:box'
	[ "$RC" = 22 ] && [ "$(cents_in_ledger)" = 7950 ] && pass=$((pass + 1)) ||
		bad "over the budget both copies refuse and charge nothing (rc=$RC cents=$(cents_in_ledger))"
	# an existing line is never rewritten: dedupe only declines to append
	printf '{"ts":%s,"cents":100,"rule":"C-BOX","tool_use":"toolu_old"}\n' "$now" >"$ledger"
	cp "$ledger" "$tmp/ledger.before"
	tu toolu_old 'pnpm env:box'
	cmp -s "$ledger" "$tmp/ledger.before" && pass=$((pass + 1)) || bad "a deduplicated call leaves the ledger byte-identical"
	: >"$ledger"

	echo "  ${pass} passed, ${fail} failed"
	[ "$fail" -eq 0 ]
}

mutation_test() {
	local self="$1" dir ids id killed=0 survived=0 copy
	dir="$(mktemp -d)"
	trap 'rm -rf "$dir"' EXIT
	mkdir -p "$dir/lib"
	cp "${self%/*}/lib/cmdline.sh" "$dir/lib/"
	# A rule id may carry more than one hyphen (C-BROWSER-AGENT): read the whole id, or the mutant
	# would disable a prefix nothing matches and report a survivor that never existed.
	ids="$(grep -vE '^[[:space:]]*#' "$self" | grep -oE '(refuse|charge) [RC]-[A-Z0-9]+(-[A-Z0-9]+)*' | awk '{print $2}' | sort -u)"
	for id in $ids; do
		copy="$dir/guard-spend.sh"
		sed -E "s/(refuse|charge) $id( |\$)/true $id\\2/g" "$self" >"$copy"
		if SELFTEST_FAILFAST=1 HOOK_ROOT="$HOOK_ROOT" bash "$copy" --self-test >/dev/null 2>&1; then
			survived=$((survived + 1))
			echo "  ✗ mutant SURVIVED: disabling $id fails no self-test case"
		else
			killed=$((killed + 1))
			echo "  ✓ disabling $id fails the self-test"
		fi
	done
	# Targeted mutants — see guard-destroy.sh's mutation_test for the `# @mut` marker convention.
	local names name lib="${self%/*}/lib/cmdline.sh"
	names="$(cat "$self" "$lib" | grep -oE '# @mut(-sub)? [a-z0-9-]+' | awk '{print $3}' | sort -u)"
	for name in $names; do
		cp "$self" "$dir/guard-spend.sh"
		cp "$lib" "$dir/lib/cmdline.sh"
		perl -i -pe 'BEGIN { $n = shift @ARGV }
			if ($next) { if (defined $sub && length $sub) { eval $sub } else { s/^(\s*)\S+/$1true/ } $next = 0 }
			if (/^\s*# \@mut(-sub)? \Q$n\E(?:\s+(.*))?$/) { $next = 1; $sub = $2 }' "$name" "$dir/guard-spend.sh" "$dir/lib/cmdline.sh"
		if cmp -s "$self" "$dir/guard-spend.sh" && cmp -s "$lib" "$dir/lib/cmdline.sh"; then
			survived=$((survived + 1))
			echo "  ✗ marker $name did not apply"
			continue
		fi
		if SELFTEST_FAILFAST=1 HOOK_ROOT="$HOOK_ROOT" bash "$dir/guard-spend.sh" --self-test >/dev/null 2>&1; then
			survived=$((survived + 1))
			echo "  ✗ mutant SURVIVED: disabling @$name fails no self-test case"
		else
			killed=$((killed + 1))
			echo "  ✓ disabling @$name fails the self-test"
		fi
	done
	echo "  ${killed} mutants killed, ${survived} survived"
	[ "$survived" -eq 0 ] && [ "$killed" -gt 0 ]
}

case "${1:-}" in
--self-test | --mutation-test)
	_s="$_self"
	case "$_s" in /*) ;; *) _s="$PWD/$_s" ;; esac
	# The repo whose workflows the table must cover: this file's own checkout.
	HOOK_ROOT="${HOOK_ROOT:-$(cd "${_s%/*}/../.." && pwd)}"
	if [ "$1" = --self-test ]; then self_test "$_s"; else mutation_test "$_s"; fi
	exit $?
	;;
--status)
	status
	exit 0
	;;
esac
main
