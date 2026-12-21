#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Keep every container on this host off the cloud metadata service (169.254.169.254).
#
# The hosted runner runs each job in its own container on the runner's network
# (deploy/prod/docker-compose.prod.yml, ALETHIA_SANDBOX_NETWORK_SEPARATED=1). That network must
# not reach the metadata service, and the runner checks it at start-up: if the address answers,
# the runner refuses to start (apps/runner/internal/agent/sandbox_select.go). This rule is what
# makes the check pass. It sits in DOCKER-USER, the chain Docker evaluates for container traffic
# and never flushes, so it covers every bridge network and leaves the host's own traffic alone.
#
#   metadata-block.sh            add the rule if it is missing (idempotent)
#   metadata-block.sh --install  also install a systemd unit that re-adds it after every Docker
#                                start, so a reboot does not leave the runner unable to start
#
# Runs as root: the deploy unit calls it (scripts/ci/deploy-console-remote.sh).
set -euo pipefail

readonly METADATA_CIDR="169.254.169.254/32"
readonly UNIT=/etc/systemd/system/alethia-metadata-block.service

add_rule() {
	# Docker creates DOCKER-USER when it starts; create it first if this runs before that.
	iptables -N DOCKER-USER 2>/dev/null || true
	if iptables -C DOCKER-USER -d "$METADATA_CIDR" -j DROP 2>/dev/null; then
		echo "metadata block: present"
	else
		iptables -I DOCKER-USER -d "$METADATA_CIDR" -j DROP
		echo "metadata block: added"
	fi
}

install_unit() {
	local self
	self="$(readlink -f "$0")"
	cat >"$UNIT.tmp" <<UNIT
[Unit]
Description=Keep containers off the cloud metadata service (Alethia hosted runner)
After=docker.service
Requires=docker.service
PartOf=docker.service

[Service]
Type=oneshot
ExecStart=/bin/bash $self
RemainAfterExit=yes

[Install]
WantedBy=docker.service
UNIT
	if ! cmp -s "$UNIT.tmp" "$UNIT" 2>/dev/null; then
		mv -f "$UNIT.tmp" "$UNIT"
		systemctl daemon-reload
	else
		rm -f "$UNIT.tmp"
	fi
	systemctl enable alethia-metadata-block.service >/dev/null
}

add_rule
if [ "${1:-}" = "--install" ]; then
	install_unit
	echo "metadata block: re-applied after every Docker start ($UNIT)"
fi
