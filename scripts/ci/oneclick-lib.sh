# shellcheck shell=bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Helpers shared by the one-click CI drivers (scripts/ci/oneclick-aws.sh, oneclick-azure.sh, run by
# .github/workflows/oneclick-*.yml; EDN-H10b, #8990). Sourced, never executed. CI only.
#
# Nothing here prints a secret. The on-VM assertion redacts every instance secret from its own
# output BEFORE that output leaves the VM, because the Actions masker cannot help here: the masks
# would have to be registered from the VM's output, and Azure's Run Command returns only the last
# 4 KiB of it, so the `::add-mask::` lines at the top are exactly what gets cut.

ONECLICK_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ONECLICK_REGISTRY="alethialabs-io"

oc_log() { printf '\n\033[1m── %s\033[0m\n' "$*"; }
oc_pass() { printf '\033[32m✓\033[0m %s\n' "$*"; }
oc_fail() {
	printf '::error::%s\n' "$*"
	exit 1
}

# oc_output KEY VALUE — record a step output (a no-op outside Actions).
oc_output() {
	[ -n "${GITHUB_OUTPUT:-}" ] || return 0
	printf '%s=%s\n' "$1" "$2" >>"$GITHUB_OUTPUT"
}

# oc_valid_version V — a platform release version (no leading v), the template's own pattern.
oc_valid_version() {
	[[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]]
}

# oc_image_published IMAGE TAG — ghcr.io/alethialabs-io/IMAGE:TAG resolves anonymously (the images
# are public; an install that needs a token is not the install an operator gets).
oc_image_published() {
	local token
	token="$(curl -fsS "https://ghcr.io/token?scope=repository:$ONECLICK_REGISTRY/$1:pull" | jq -r '.token // empty')" || return 1
	[ -n "$token" ] || return 1
	curl -fs -o /dev/null -H "Authorization: Bearer $token" \
		-H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' \
		"https://ghcr.io/v2/$ONECLICK_REGISTRY/$1/manifests/$2"
}

# oc_wait_for_images VERSION TIMEOUT_S — wait until every image the bundle runs is published at
# VERSION. A release tag is pushed before release-platform.yml finishes publishing its images, and a
# VM that boots first would fail on a pull and be billed for it.
oc_wait_for_images() {
	local version="$1" timeout="$2" waited=0 img missing
	while :; do
		missing=""
		for img in console-migrate console runner docs; do
			oc_image_published "$img" "$version" || missing="$missing $img"
		done
		[ -n "$missing" ] || { oc_pass "every image is published at $version"; return 0; }
		[ "$waited" -lt "$timeout" ] || oc_fail "not published at $version after ${timeout}s:$missing (is $version a platform release?)"
		echo "waiting for:$missing (${waited}s)"
		sleep 30
		waited=$((waited + 30))
	done
}

# oc_assert_script BASE_URL — print a self-contained shell script that runs scripts/ci/selfhost-assert.sh
# (this tree's copy, not the installed release's: a release cut before the assertion existed must
# still be judged by it) on the VM against the installed bundle, with MCP left to the outside check.
# BASE_URL is the instance's public origin, https://<public IP> when the template had no domain:
# Caddy then serves only that site, so the health check goes through it and its certificate, the
# way the self-host nightly's public-IP leg does.
#
# The health check is made to that URL but CONNECTED to Caddy on the VM's loopback (selfhost-assert.sh's
# CONNECT_TO): the request still names https://<ip>, and the certificate is still verified for <ip>,
# but it never leaves the VM. A VM asking for its own public address is a hairpin, and whether one is
# answered is the cloud network's choice, not the install's: EC2 answered it (one-click AWS run
# 50607651813), Azure did not (run 50607654757: /api/health through https://<ip> never answered from
# the VM in 420 s, while the install's own check inside the app container had passed). The public path
# is what the outside check (oc_mcp_outside, from the Actions runner) proves. The hairpin is still
# tried once and its result printed, gating nothing, so a run says which of the two it was.
#
# Its output has every instance secret redacted and every workflow command neutralised, and it ends
# with one line `ONECLICK_ASSERT_RC=<n>`, which is how the caller learns the result through an API
# (Azure's Run Command) that reports no exit code. Azure returns only the last 4 KiB of that output,
# and a failing assertion dumps every container's log after its own lines, which pushed the line that
# said WHICH check failed out of the 4 KiB (run 50607654757). So the container logs are printed first
# and the assertion's own lines last, next to the result.
oc_assert_script() {
	local base_url="${1:?oc_assert_script BASE_URL}" bundle hostport host port
	[[ "$base_url" =~ ^https?://[0-9A-Za-z.:-]+$ ]] || oc_fail "oc_assert_script: not an origin: $base_url"
	hostport="${base_url#*://}"
	host="${hostport%%:*}"
	port="${hostport#"$host"}"
	port="${port#:}"
	if [ -z "$port" ]; then
		case "$base_url" in https://*) port=443 ;; *) port=80 ;; esac
	fi
	bundle="$(tar -C "$ONECLICK_ROOT" -czf - scripts/ci/selfhost-assert.sh scripts/ci/selfhost-lib.sh | base64 | tr -d '\n')"
	cat <<EOF
#!/bin/bash
set -u
work="\$(mktemp -d)"
printf '%s' '$bundle' | base64 -d | tar -C "\$work" -xzf -
out="\$work/assert.log"
ALETHIA_DIR=/opt/alethia BASE_URL=$base_url CONNECT_TO=$host:$port:127.0.0.1:$port \\
	bash "\$work/scripts/ci/selfhost-assert.sh" --skip-mcp >"\$out" 2>&1
rc=\$?
# The hairpin, for the record only: the same request without CONNECT_TO, to the VM's own public address.
hairpin="\$(curl -s -o /dev/null --max-time 10 -w '%{http_code}' "$base_url/api/health" 2>/dev/null)"
echo "hairpin (not asserted): $base_url/api/health from the VM answered HTTP \${hairpin:-000} (000: no answer)" >>"\$out"
# The instance secrets, read the way selfhost-lib.sh's mask_instance_secrets reads them, are
# replaced in the output before any of it is returned.
secrets="\$work/secrets"
: >"\$secrets"
if [ -f /opt/alethia/deploy/selfhost/secrets.manifest ] && [ -f /opt/alethia/.env ]; then
	for name in \$(awk '\$1 == "secret" { print \$2 }' /opt/alethia/deploy/selfhost/secrets.manifest); do
		sed -n "s/^\$name=//p" /opt/alethia/.env | tail -n 1 >>"\$secrets"
	done
fi
python3 - "\$secrets" "\$out" <<'PY'
import sys
secrets = [s.rstrip("\n") for s in open(sys.argv[1]) if len(s.strip()) >= 4]
lines = list(open(sys.argv[2], errors="replace"))
# The container logs (from the first "── diagnostics:" header to the end of the assertion's own output)
# first, then the assertion's lines and the hairpin line, so they are what the 4 KiB tail keeps.
hair = [l for l in lines if l.startswith("hairpin (not asserted):")]
body = [l for l in lines if l not in hair]
diag = next((i for i, l in enumerate(body) if "── diagnostics:" in l), None)
if diag is not None:
    body = body[diag:] + body[:diag]
for line in body + hair:
    for s in secrets:
        line = line.replace(s, "***")
    if line.startswith("::"):
        line = "  " + line
    sys.stdout.write(line)
PY
rm -rf "\$work"
echo "ONECLICK_ASSERT_RC=\$rc"
EOF
}

# oc_collect_script — print a shell script that gathers what a failed boot left behind: the tail of
# cloud-init's log (the boot script runs without -x, so it holds no secret) and the containers.
oc_collect_script() {
	cat <<'EOF'
#!/bin/bash
echo "== cloud-init-output.log (last 120 lines)"
tail -n 120 /var/log/cloud-init-output.log 2>/dev/null | sed 's/^::/  ::/' || echo "(none)"
echo "== docker compose ps"
if [ -d /opt/alethia ]; then
	cd /opt/alethia && docker compose -f docker-compose.yml -f deploy/selfhost/docker-compose.selfhost.yml ps -a 2>&1 | sed 's/^::/  ::/'
else
	echo "(no /opt/alethia: the installer never ran)"
fi
EOF
}

# oc_assert_rc FILE — the ONECLICK_ASSERT_RC an assertion's returned output ends with, or 99 when
# the line is missing (the output was cut, or the script never finished).
oc_assert_rc() {
	local rc
	rc="$(grep -o 'ONECLICK_ASSERT_RC=[0-9]*' "$1" | tail -n 1 | cut -d= -f2)"
	echo "${rc:-99}"
}

# oc_mcp_outside BASE_URL — the MCP discovery chain, asked from the Actions runner over the public
# address: what an agent on the internet sees, not what the VM sees of itself.
oc_mcp_outside() {
	oc_log "MCP discovery from outside ($1)"
	bash "$ONECLICK_ROOT/scripts/check-mcp-discovery.sh" "$1" || oc_fail "the MCP discovery chain is broken from outside the VM ($1)"
}
