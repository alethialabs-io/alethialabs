#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Install CI, leg L3 on Hetzner: one disposable VM per job, the way an operator starts — a fresh
# Ubuntu server with nothing on it but SSH. Used by .github/workflows/selfhost-nightly.yml (EDN-H12,
# #6946). CI only: it spends money in the Hetzner project HCLOUD_TOKEN names.
#
#   scripts/ci/selfhost-hcloud-vm.sh install-cli          # the pinned hcloud CLI, checksum-verified
#   scripts/ci/selfhost-hcloud-vm.sh up                   # create the VM, wait for it, push the scripts
#   scripts/ci/selfhost-hcloud-vm.sh run [KEY=VALUE…] -- scripts/ci/selfhost-<x>.sh [args…]
#   scripts/ci/selfhost-hcloud-vm.sh ip                   # the VM's public IPv4 address (after `up`)
#   scripts/ci/selfhost-hcloud-vm.sh down                 # delete this VM, sweep stale ones, verify
#
# Env: HCLOUD_TOKEN         the Hetzner Cloud API token (never printed; the hcloud CLI reads it)
#      SELFHOST_VM_NAME     selfhost-l3-<run id>-<attempt>-<job>, unique per job (required)
#      SELFHOST_VM_TYPES    server types to try in order (default "cx33 cpx32": 4 vCPU, 8 GB — an
#                           instance needs 5–7 GB)
#      SELFHOST_VM_LOCATIONS  locations to try for each type (default "nbg1 fsn1 hel1")
#      SELFHOST_PUBLIC_ORIGIN 1: the firewall also opens inbound TCP 80 and 443 from anywhere, so the
#                           instance can serve its public HTTPS origin and Let's Encrypt can validate
#                           its IP address (HTTP-01 on 80, TLS-ALPN-01 on 443). Default: SSH only.
#
# WHAT RUNS ON THE VM. `up` copies this checkout's scripts/ci/selfhost-*.sh and
# scripts/check-mcp-discovery.sh to /root/ci, and `run` executes one of them there as root over
# SSH. Those scripts are the same ones the GitHub-hosted legs run (they use sudo, which root has);
# the INSTALLER they fetch is the release's own, at its tag. Docker is not preinstalled: install.sh
# installs it, as it does for an operator. `run` sets GITHUB_ACTIONS=true on the VM so the scripts'
# `::add-mask::` lines for the instance's secrets come back over SSH on stdout, where the Actions
# runner reads workflow commands — the same masking a GitHub-hosted leg gets.
#
# SAFETY. The Hetzner account is shared with production (e2e-nightly.yml's header). Every resource
# this creates — one server, one firewall (inbound TCP 22, plus 80 and 443 with SELFHOST_PUBLIC_ORIGIN=1),
# one SSH key — carries the labels alethia-ci=selfhost-l3 and ci-vm=<SELFHOST_VM_NAME>, and every
# delete is scoped to them: `down` deletes what carries THIS job's ci-vm label, then anything carrying
# alethia-ci=selfhost-l3 that is older than four hours (a job whose runner died before its own
# `down`). The one other thing it touches is a stale cluster the INSTANCE created
# (selfhost-cluster.sh): a server carrying alethia_ci=selfhost-l3, older than four hours, whose
# cluster label has this leg's shape sl3-<run>-<attempt>-development, handed to
# scripts/e2e/hcloud-cleanup.sh, which deletes only what carries that cluster label. It lists or
# deletes nothing else, and refuses to run with a name that does not look like this job's.
#
# COST. cx33 is EUR 0.0136 an hour gross (hcloud server-type describe, 2026-12-07; cpx32, the
# fallback, EUR 0.0569 in nbg1/fsn1), plus a primary IPv4. A job holds its VM for one to two hours,
# so a run of two jobs is under EUR 0.10 on cx33 and under EUR 0.25 on the fallback.
# ../harness/hooks/guard-spend.sh prices a dispatch at EUR 1.00 (C-SELFHOST), deliberately above it.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=scripts/ci/selfhost-lib.sh
. "$ROOT/scripts/ci/selfhost-lib.sh"

HCLOUD_CLI_VERSION="v1.67.0"
SUITE_LABEL="alethia-ci=selfhost-l3"
# The label every cluster the INSTANCE creates carries (the org's `ci` classification, selfhost-cluster.sh).
CLUSTER_SUITE_LABEL="alethia_ci=selfhost-l3"
STATE_DIR="${RUNNER_TEMP:-/tmp}/selfhost-vm"
VM_TYPES="${SELFHOST_VM_TYPES:-cx33 cpx32}"
VM_LOCATIONS="${SELFHOST_VM_LOCATIONS:-nbg1 fsn1 hel1}"
VM_IMAGE="ubuntu-24.04"
STALE_HOURS=4
REMOTE_DIR="/root/ci"

# vm_name — SELFHOST_VM_NAME, refused unless it is shaped like one job's name. Every delete is
# scoped by it, so an empty or generic value must never reach a selector.
vm_name() {
	local n="${SELFHOST_VM_NAME:-}"
	[[ "$n" =~ ^selfhost-l3-[0-9]+-[0-9]+-[a-z]+$ ]] || ci_fail "SELFHOST_VM_NAME is not selfhost-l3-<run id>-<attempt>-<job>: '$n'"
	printf '%s' "$n"
}

require_token() {
	[ -n "${HCLOUD_TOKEN:-}" ] || ci_fail "HCLOUD_TOKEN is not set"
}

ssh_opts() {
	printf '%s\n' -i "$STATE_DIR/id_ed25519" -o BatchMode=yes -o ConnectTimeout=15 \
		-o StrictHostKeyChecking=accept-new -o "UserKnownHostsFile=$STATE_DIR/known_hosts" \
		-o ServerAliveInterval=30 -o ServerAliveCountMax=10 -o LogLevel=ERROR
}

# vm_ssh ARGS… — ssh to the VM as root.
vm_ssh() {
	local ip opts
	ip="$(cat "$STATE_DIR/ip")"
	mapfile -t opts < <(ssh_opts)
	# shellcheck disable=SC2029 # the command is built for the VM's shell on purpose (cmd_run quotes it)
	ssh "${opts[@]}" "root@$ip" "$@"
}

cmd_install_cli() {
	local tmp base
	tmp="$(mktemp -d)"
	base="https://github.com/hetznercloud/cli/releases/download/${HCLOUD_CLI_VERSION}"
	# Downloaded to a file, not piped, and checked against the release's checksums (e2e-nightly.yml).
	curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 20 -o "$tmp/hcloud-linux-amd64.tar.gz" "$base/hcloud-linux-amd64.tar.gz"
	curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 20 -o "$tmp/checksums.txt" "$base/checksums.txt"
	(cd "$tmp" && grep ' hcloud-linux-amd64.tar.gz$' checksums.txt | sha256sum -c -)
	tar -xzf "$tmp/hcloud-linux-amd64.tar.gz" -C "$tmp" hcloud
	sudo mv "$tmp/hcloud" /usr/local/bin/hcloud
	hcloud version
}

cmd_up() {
	require_token
	local name labels t l created=""
	name="$(vm_name)"
	labels=(--label "$SUITE_LABEL" --label "ci-vm=$name")
	mkdir -p "$STATE_DIR"
	rm -f "$STATE_DIR/id_ed25519" "$STATE_DIR/id_ed25519.pub" "$STATE_DIR/known_hosts"
	ssh-keygen -q -t ed25519 -N '' -C "$name" -f "$STATE_DIR/id_ed25519"

	local rules='{"direction":"in","protocol":"tcp","port":"22","source_ips":["0.0.0.0/0","::/0"],"description":"ssh from the CI runner"}'
	local opened="inbound TCP 22 only"
	if [ "${SELFHOST_PUBLIC_ORIGIN:-0}" = 1 ]; then
		rules+=',{"direction":"in","protocol":"tcp","port":"80","source_ips":["0.0.0.0/0","::/0"],"description":"http: ACME HTTP-01 and the redirect to https"}'
		rules+=',{"direction":"in","protocol":"tcp","port":"443","source_ips":["0.0.0.0/0","::/0"],"description":"https: the public origin and ACME TLS-ALPN-01"}'
		opened="inbound TCP 22, 80 and 443"
	fi
	ci_log "creating $name: ssh key, firewall ($opened), server"
	hcloud ssh-key create --name "$name" --public-key-from-file "$STATE_DIR/id_ed25519.pub" "${labels[@]}" >/dev/null
	printf '[%s]\n' "$rules" >"$STATE_DIR/rules.json"
	hcloud firewall create --name "$name" --rules-file "$STATE_DIR/rules.json" "${labels[@]}" >/dev/null
	# jq for the scripts' JSON checks. The apt timers are stopped so a first-boot unattended upgrade
	# cannot hold the dpkg lock while install.sh installs Docker — an operator would wait it out; a
	# CI run that races it only tells us about Ubuntu's boot timers.
	cat >"$STATE_DIR/user-data.yml" <<-'EOF'
		#cloud-config
		package_update: true
		packages: [jq]
		runcmd:
		  - systemctl stop apt-daily.timer apt-daily-upgrade.timer unattended-upgrades.service apt-daily.service apt-daily-upgrade.service || true
	EOF

	for t in $VM_TYPES; do
		for l in $VM_LOCATIONS; do
			echo "  trying $t in $l"
			if hcloud server create --name "$name" --type "$t" --image "$VM_IMAGE" --location "$l" \
				--ssh-key "$name" --firewall "$name" --user-data-from-file "$STATE_DIR/user-data.yml" \
				"${labels[@]}" >/dev/null; then
				created="$t in $l"
				break 2
			fi
			# A create that failed while waiting on its action can still have made the server.
			if hcloud server describe "$name" >/dev/null 2>&1; then
				created="$t in $l (the create reported an error, but the server exists)"
				break 2
			fi
		done
	done
	[ -n "$created" ] || ci_fail "no server type in '$VM_TYPES' could be created in any of '$VM_LOCATIONS'"
	hcloud server ip "$name" >"$STATE_DIR/ip"
	ci_pass "server $name: $created, $(cat "$STATE_DIR/ip")"

	ci_log "waiting for SSH and cloud-init"
	local waited=0
	until vm_ssh true 2>/dev/null; do
		[ "$waited" -lt 300 ] || ci_fail "SSH to $name did not answer within 300s"
		sleep 5
		waited=$((waited + 5))
	done
	# cloud-init exits 2 for "done, with recoverable errors" on recent releases; jq is what matters.
	# The first SSH that answers can come while cloud-init is still running, and cloud-init may restart
	# sshd under it (run 48343345834: SSH answered, then the very next connection timed out during the
	# banner exchange and the leg failed on a VM that was booting normally). So a TRANSPORT failure
	# (ssh's own exit 255) is retried within the same 300s budget; only an answer from the VM that
	# cloud-init failed, or the budget running out, fails the leg.
	local rc
	while :; do
		rc=0
		# shellcheck disable=SC2016 # $? and $rc are the VM's, so they stay single-quoted
		vm_ssh 'cloud-init status --wait >/dev/null; rc=$?; [ "$rc" -eq 0 ] || [ "$rc" -eq 2 ]' || rc=$?
		[ "$rc" -eq 255 ] || break
		[ "$waited" -lt 300 ] || ci_fail "SSH to $name kept dropping while waiting for cloud-init (300s)"
		sleep 5
		waited=$((waited + 5))
	done
	[ "$rc" -eq 0 ] || ci_fail "cloud-init on $name did not finish"
	vm_ssh 'command -v jq >/dev/null && command -v git >/dev/null && command -v openssl >/dev/null && command -v sudo >/dev/null' ||
		ci_fail "$name is missing jq, git, openssl or sudo after cloud-init"

	ci_log "copying the install CI scripts to $name:$REMOTE_DIR"
	(cd "$ROOT" && tar -czf - scripts/ci/selfhost-*.sh scripts/check-mcp-discovery.sh) |
		vm_ssh "rm -rf $REMOTE_DIR && mkdir -p $REMOTE_DIR/tmp && tar -xzf - -C $REMOTE_DIR"
	ci_pass "$name is ready"
}

cmd_run() {
	local envs=() kv script remote a
	while [ $# -gt 0 ] && [ "$1" != "--" ]; do
		kv="$1"
		[[ "$kv" =~ ^[A-Z_][A-Z0-9_]*= ]] || ci_fail "run: not KEY=VALUE: $kv"
		envs+=("$kv")
		shift
	done
	[ "${1:-}" = "--" ] || ci_fail "usage: $0 run [KEY=VALUE…] -- scripts/ci/selfhost-<x>.sh [args…]"
	shift
	script="${1:-}"
	[[ "$script" =~ ^scripts/ci/selfhost-[a-z-]+\.sh$ ]] || ci_fail "run: only scripts/ci/selfhost-*.sh run on the VM, not '$script'"
	shift
	remote="cd $REMOTE_DIR && env GITHUB_ACTIONS=true RUNNER_TEMP=$REMOTE_DIR/tmp"
	remote+=" GITHUB_REPOSITORY=$(printf '%q' "${GITHUB_REPOSITORY:-alethialabs-io/alethialabs}")"
	for kv in "${envs[@]}"; do remote+=" $(printf '%q' "$kv")"; done
	remote+=" bash $(printf '%q' "$script")"
	for a in "$@"; do remote+=" $(printf '%q' "$a")"; done
	vm_ssh "$remote"
}

# ids_by SELECTOR TYPE — ids of TYPE (server|firewall|ssh-key) carrying SELECTOR. Fails when the
# listing fails: "could not look" must never read as "nothing there".
ids_by() {
	case "$1" in *"$SUITE_LABEL"*) ;; *) ci_fail "INTERNAL: selector '$1' is not scoped to $SUITE_LABEL" ;; esac
	hcloud "$2" list --selector "$1" -o noheader -o columns=id
}

# delete_all SELECTOR — delete every server, then firewall, then SSH key carrying SELECTOR.
delete_all() {
	local sel="$1" ty ids id try
	for ty in server firewall ssh-key; do
		# Listed first, not in the loop header: a failed substitution there is an empty loop.
		ids="$(ids_by "$sel" "$ty")" || { echo "  ✗ could not list ${ty}s carrying $sel"; return 1; }
		for id in $ids; do
			# A firewall can stay "in use" for a moment after its server is gone.
			for try in 1 2 3 4 5 6; do
				if hcloud "$ty" delete "$id" >/dev/null; then
					echo "  deleted $ty $id"
					break
				fi
				[ "$try" -lt 6 ] || { echo "  ✗ could not delete $ty $id"; return 1; }
				sleep 10
			done
		done
	done
}

cmd_down() {
	require_token
	local name own rc=0 ty left cutoff stale
	name="$(vm_name)"
	own="$SUITE_LABEL,ci-vm=$name"

	ci_log "deleting $name (selector $own)"
	delete_all "$own" || rc=1

	ci_log "sweeping $SUITE_LABEL resources older than ${STALE_HOURS}h (a job whose runner died before its teardown)"
	cutoff=$(($(date -u +%s) - STALE_HOURS * 3600))
	for ty in server firewall ssh-key; do
		# `created` is RFC 3339 with an offset; drop fractions and normalise +00:00 to Z for jq.
		if ! stale="$(hcloud "$ty" list --selector "$SUITE_LABEL" -o json |
			jq -r --argjson cutoff "$cutoff" '.[] | select((.created | sub("\\.[0-9]+"; "") | sub("\\+00:00$"; "Z") | fromdateiso8601) < $cutoff) | .labels["ci-vm"] // empty')"; then
			echo "  ✗ could not list ${ty}s to sweep"
			rc=1
			continue
		fi
		for left in $(printf '%s\n' "$stale" | sort -u); do
			[[ "$left" =~ ^selfhost-l3-[0-9]+-[0-9]+-[a-z]+$ ]] || continue
			echo "  stale: $left"
			delete_all "$SUITE_LABEL,ci-vm=$left" || rc=1
		done
	done

	# A cluster the instance created (selfhost-cluster.sh) carries the template's cluster=<name> and the
	# run's classification label alethia_ci=selfhost-l3, never alethia-ci (that label is this script's,
	# on the VM, its firewall and its key). A run whose runner died before its own always() cleanup
	# leaves one; the e2e cleanup script deletes it by its cluster label, never by anything wider.
	ci_log "sweeping instance-created clusters (alethia_ci=selfhost-l3) older than ${STALE_HOURS}h"
	if ! stale="$(hcloud server list --selector "$CLUSTER_SUITE_LABEL" -o json |
		jq -r --argjson cutoff "$cutoff" '.[] | select((.created | sub("\\.[0-9]+"; "") | sub("\\+00:00$"; "Z") | fromdateiso8601) < $cutoff) | .labels["cluster"] // empty')"; then
		echo "  ✗ could not list servers carrying $CLUSTER_SUITE_LABEL"
		rc=1
	else
		for left in $(printf '%s\n' "$stale" | sort -u); do
			[[ "$left" =~ ^sl3-[0-9]+-[0-9]+-development$ ]] || continue
			echo "  stale cluster: $left"
			bash "$ROOT/scripts/e2e/hcloud-cleanup.sh" "$left" || rc=1
		done
	fi

	ci_log "verifying nothing of $name is left"
	for ty in server firewall ssh-key; do
		if ! left="$(ids_by "$own" "$ty")"; then
			echo "  ✗ could not list ${ty}s: the teardown is UNVERIFIED"
			rc=1
		elif [ -n "$left" ]; then
			echo "  ✗ $ty still standing: $(printf '%s' "$left" | tr '\n' ' ')"
			rc=1
		fi
	done
	rm -f "$STATE_DIR/id_ed25519" "$STATE_DIR/id_ed25519.pub"
	[ "$rc" -eq 0 ] || ci_fail "the teardown of $name did not finish clean (above): check the Hetzner project for resources labelled ci-vm=$name"
	ci_pass "nothing labelled ci-vm=$name is left"
}

case "${1:-}" in
	install-cli) cmd_install_cli ;;
	up) cmd_up ;;
	ip) cat "$STATE_DIR/ip" ;;
	run) shift; cmd_run "$@" ;;
	down) cmd_down ;;
	*)
		echo "usage: $0 install-cli | up | ip | run [KEY=VALUE…] -- <script> [args…] | down" >&2
		exit 64
		;;
esac
