#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# deploy/helm/check.sh — the static half of the chart's verification (editions spec, leg L1): lint,
# render, and the properties the self-hosted label promises of the chart. Needs only helm, awk, grep
# and jq; no cluster. CI runs it in the `addon-charts-render` job of ci.yml. The live half (leg L4,
# install on kind, console healthy and runner online) is the install-CI lane's (EDN-H4, #6941).
#
#   bash deploy/helm/check.sh
#
# What it holds:
#   - `helm lint --strict` is clean for the default values and for each documented variant;
#   - the chart renders no Secret and no secret value: every instance secret is a secretKeyRef;
#   - the secrets it reads are exactly the `required` entries of deploy/selfhost/secrets.manifest
#     whose consumers are services the chart runs (checked again against a mutated manifest, which
#     must fail, so the comparison is known to be able to fail);
#   - every Alethia image runs at one tag, the chart's appVersion, and `latest` is refused;
#   - the community edition is the default and runs console-community;
#   - nothing falls back to a hosted domain, and `url` and `secrets.existingSecret` are required;
#   - appVersion is the version release-please writes (the marker, the config entry, and
#     deploy/releases.json once a platform release has been cut from the tree).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CHART="$ROOT/deploy/helm/alethia"
MANIFEST="$ROOT/deploy/selfhost/secrets.manifest"
# Services in the self-host bundle that this chart runs (secrets.manifest's consumer names).
CHART_SERVICES="postgres migrate app runner seaweedfs"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

failed=0
fail() { echo "::error::helm chart: $*"; failed=1; }
ok() { echo "ok   $*"; }

BASE=(--set url=https://alethia.example.com --set secrets.existingSecret=alethia-instance)

render() { helm template t "$CHART" "${BASE[@]}" "$@"; }

# ── Lint ────────────────────────────────────────────────────────────────────────────────────────
lint() {
	local label="$1"; shift
	if helm lint "$CHART" --strict "${BASE[@]}" "$@" >"$TMP/lint.out" 2>&1; then
		ok "helm lint --strict ($label)"
	else
		cat "$TMP/lint.out"
		fail "helm lint --strict failed ($label)"
	fi
}
lint "defaults"
lint "enterprise edition" --set edition=enterprise
lint "ingress with TLS" --set ingress.enabled=true --set ingress.className=nginx --set ingress.tls.enabled=true --set ingress.tls.secretName=alethia-tls
lint "managed Postgres and object store" --set postgres.enabled=false --set postgres.host=db.internal \
	--set objectStore.enabled=false --set objectStore.endpoint=https://s3.eu-central-1.amazonaws.com
lint "no docs, no runner, no rbac" --set docs.enabled=false --set runner.enabled=false --set rbac.create=false

# ── Render ──────────────────────────────────────────────────────────────────────────────────────
render >"$TMP/default.yaml"
render --set edition=enterprise >"$TMP/enterprise.yaml"

if grep -qE '^kind: Secret$' "$TMP/default.yaml"; then
	fail "the chart renders a Secret; instance secrets come only from secrets.existingSecret"
else
	ok "no Secret rendered"
fi

# A value under `env:` that looks like an instance secret's name with a literal value would be an
# inline secret. Every manifest name must appear only as an env name backed by valueFrom, or as a
# secretKeyRef key.
inline=""
for name in $(SECRETS_MANIFEST="$MANIFEST" sh -c '. "$1"; manifest_secrets all' sh "$ROOT/deploy/selfhost/secrets.sh"); do
	if awk -v n="$name" '
		$0 ~ "- name: " n "$" { getline nxt; if (nxt ~ /^[[:space:]]*value:/) found = 1 }
		END { exit !found }' "$TMP/default.yaml"; then
		inline="$inline $name"
	fi
done
if [ -n "$inline" ]; then fail "instance secrets given a literal value:$inline"; else ok "no instance secret has a literal value"; fi

if grep -qF 'alethialabs.io' "$TMP/default.yaml"; then
	fail "the render names a hosted domain (alethialabs.io): $(grep -nF 'alethialabs.io' "$TMP/default.yaml" | head -3)"
else
	ok "no hosted domain in the render"
fi

app_version="$(awk -F'"' '/^appVersion:/ { print $2 }' "$CHART/Chart.yaml")"
images="$(grep -oE 'ghcr\.io/alethialabs-io/[a-z-]+:[^" ]+' "$TMP/default.yaml" | sort -u)"
bad_tags="$(printf '%s\n' "$images" | grep -v ":${app_version}\$" || true)"
if [ -n "$bad_tags" ]; then fail "images not at appVersion $app_version: $bad_tags"; else ok "every Alethia image at $app_version"; fi
for img in console-community console-migrate runner docs; do
	printf '%s\n' "$images" | grep -q "/$img:" || fail "default render runs no $img image"
done
grep -q 'ghcr.io/alethialabs-io/console:' "$TMP/default.yaml" && fail "the default (community) edition runs the enterprise console image"
grep -q 'ghcr.io/alethialabs-io/console:' "$TMP/enterprise.yaml" || fail "edition=enterprise does not run the console image"
grep -q 'console-community:' "$TMP/enterprise.yaml" && fail "edition=enterprise still runs console-community"
ok "editions select console-community (default) and console (enterprise)"

# ── Refusals: each must FAIL to render ──────────────────────────────────────────────────────────
refuse() {
	local label="$1"; shift
	if helm template t "$CHART" "$@" >/dev/null 2>"$TMP/refuse.err"; then
		fail "rendered when it must refuse: $label"
	else
		ok "refuses: $label ($(head -1 "$TMP/refuse.err" | sed 's/^Error: //' | cut -c1-90))"
	fi
}
refuse "no url" --set secrets.existingSecret=s
refuse "no secrets.existingSecret" --set url=https://alethia.example.com
refuse "image.tag=latest" "${BASE[@]}" --set image.tag=latest
refuse "a non-http url" --set url=ftp://alethia.example.com --set secrets.existingSecret=s
refuse "an unknown edition" "${BASE[@]}" --set edition=pro
refuse "external Postgres without a host" "${BASE[@]}" --set postgres.enabled=false
refuse "external object store without an endpoint" "${BASE[@]}" --set objectStore.enabled=false

# ── The manifest's secret set ───────────────────────────────────────────────────────────────────
# chart_secrets_ok MANIFEST — the chart's preflight list equals the manifest's required entries
# consumed by a service the chart runs, and every secretKeyRef names a manifest entry.
chart_secrets_ok() {
	local manifest="$1" want have refs unknown
	want="$(awk -v svcs="$CHART_SERVICES" '
		BEGIN { n = split(svcs, s, " "); for (i = 1; i <= n; i++) run[s[i]] = 1 }
		/^[[:space:]]*#/ { next }
		$1 == "secret" && $4 == "required" {
			m = split($6, c, ","); for (i = 1; i <= m; i++) if (c[i] in run) { print $2; break }
		}' "$manifest" | sort -u)"
	have="$(sed -n 's/^ *for n in \(.*\); do$/\1/p' "$TMP/default.yaml" | tr ' ' '\n' | sed '/^$/d' | sort -u)"
	refs="$(grep -A3 'secretKeyRef:' "$TMP/default.yaml" | sed -n 's/^ *key: \([A-Z0-9_]*\)$/\1/p' | sort -u)"
	if [ "$want" != "$have" ]; then
		echo "  manifest wants: $(tr "\n" " " <<<"$want")"
		echo "  chart checks:   $(tr "\n" " " <<<"$have")"
		return 1
	fi
	unknown="$(comm -23 <(printf '%s\n' "$refs") <(awk '$1 == "secret" { print $2 }' "$manifest" | sort -u) | grep -vx 'ALETHIA_CRED_ENCRYPTION_KID' || true)"
	if [ -n "$unknown" ]; then
		echo "  secretKeyRef to names not in the manifest: $(tr "\n" " " <<<"$unknown")"
		return 1
	fi
	return 0
}
if chart_secrets_ok "$MANIFEST"; then
	ok "the chart reads exactly the manifest's required secrets for its services"
else
	fail "the chart's instance secrets differ from deploy/selfhost/secrets.manifest (alethia.instanceSecrets in _helpers.tpl)"
fi
# The comparison must be able to fail: a manifest with one more required secret for `app` is refused.
cp "$MANIFEST" "$TMP/mutated.manifest"
echo "secret ALETHIA_CHECK_MUTANT hex32 required yes app" >>"$TMP/mutated.manifest"
if chart_secrets_ok "$TMP/mutated.manifest" >/dev/null; then
	fail "self-test: the secret-set comparison accepted a manifest with an extra required secret"
else
	ok "self-test: an extra required secret in the manifest is caught"
fi

# ── The release version ─────────────────────────────────────────────────────────────────────────
if ! [[ "$app_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
	fail "appVersion \"$app_version\" is not a release version"
fi
grep -qE '^appVersion: "[^"]+" # x-release-please-version$' "$CHART/Chart.yaml" ||
	fail "Chart.yaml's appVersion line lost its x-release-please-version marker; release-please would stop writing it"
jq -e '.packages.deploy["extra-files"] | map(if type == "string" then . else .path end) | index("helm/alethia/Chart.yaml")' \
	"$ROOT/release-please-config.json" >/dev/null ||
	fail "release-please-config.json does not list helm/alethia/Chart.yaml under the deploy package's extra-files"
manifest_version="$(jq -r '.version' "$ROOT/deploy/releases.json")"
# 0.0.0 means no platform release has been cut from this tree (dev); a release commit writes both.
if [ "$manifest_version" != "0.0.0" ] && [ "$manifest_version" != "$app_version" ]; then
	fail "appVersion $app_version differs from deploy/releases.json $manifest_version"
fi
ok "appVersion $app_version (deploy/releases.json: $manifest_version)"

if [ "$failed" -ne 0 ]; then
	echo "helm chart: FAILED"
	exit 1
fi
echo "helm chart: all checks passed"
