#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# deploy/helm/check.sh — the static half of the chart's verification (editions spec, leg L1; H9 §1.4
# item 1): lint, render, and the properties the chart promises. Needs helm, jq, node and openssl; no
# cluster, and it fetches nothing. CI runs it in the `addon-charts-render` job of ci.yml, and on every
# supported Helm line (3.19.x and 4) beside `ct lint` in selfhost-static.yml (job `chart`). The live half (leg
# L4, install on kind) is selfhost-helm.yml.
#
#   bash deploy/helm/check.sh            # HELM=/path/to/helm to use another binary
#
# What it holds:
#   - `helm lint --strict` is clean for every documented variant, deploy/helm/alethia/ci/*-values.yaml
#     (the same files `ct lint` reads);
#   - the chart renders no Secret and no secret value: every instance secret is a secretKeyRef;
#   - the secrets it reads are exactly the `required` entries of deploy/selfhost/secrets.manifest
#     whose consumers are services the chart runs, with OpenFGA off (the default) and on;
#   - OpenFGA (H9-F1) is off by default, refused without edition=enterprise, and when on points the
#     console at it as compose does;
#   - the secrets Job (D1) generates every manifest generator's shape, is rendered only without
#     secrets.existingSecret, and its Role reaches no Secret but its own;
#   - images (D2): no image string outside the `alethia.image` helper, and every rendered image comes
#     from `images.*`; every Alethia image runs at one tag, the chart's appVersion, and `latest` is
#     refused;
#   - values (D3, M6): no secret-shaped key in values.schema.json, and `global` is accepted;
#   - pods (D8, D9): every pod template carries podLabels and podAnnotations, every container has a CPU
#     request, and every pod meets the `restricted` Pod Security Standard, except RESTRICTED_EXCEPTIONS;
#   - the community edition is the default; nothing falls back to a hosted domain; `url` is required;
#   - appVersion is the version release-please writes.
#
# Each property is also checked against a mutated chart (or manifest) that must FAIL it, so every
# check is known to be able to fail.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CHART="$ROOT/deploy/helm/alethia"
MANIFEST="$ROOT/deploy/selfhost/secrets.manifest"
JOB_SCRIPT="$CHART/files/secrets-job.mjs"
HELM="${HELM:-helm}"
# Services in the self-host bundle that this chart runs (secrets.manifest's consumer names).
CHART_SERVICES="postgres migrate app runner seaweedfs"
# The compose `enterprise` profile's services, which the chart runs only with openfga.enabled.
OPENFGA_SERVICES="openfga-db openfga-migrate openfga"
# Components allowed to miss the `restricted` Pod Security Standard, each with its reason. None today:
# every component runs as its image's own non-root user. Add "component" here only with a reason.
RESTRICTED_EXCEPTIONS=""
# The only component whose pod may automount a ServiceAccount token: the secrets Job's single
# container calls the API. The wait-for-Job init containers mount theirs explicitly (api-token).
AUTOMOUNT_ALLOWED="secrets"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

failed=0
fail() { echo "::error::helm chart: $*"; failed=1; }
ok() { echo "ok   $*"; }

for tool in "$HELM" jq node openssl; do
	command -v "$tool" >/dev/null || { echo "::error::helm chart: $tool is not on PATH"; exit 1; }
done
echo "helm $("$HELM" version --short 2>/dev/null || "$HELM" version)"

BASE=(--set url=https://alethia.example.com)
CI_VALUES=("$CHART"/ci/*-values.yaml)

render() { "$HELM" template t "$CHART" "${BASE[@]}" "$@"; }

# to_json RENDER_FILE — the rendered documents as one JSON object {"items": [...]}. helm itself does
# the YAML parsing (fromYaml in a throwaway chart), so the checks below read structure, not text.
to_json() {
	local j="$TMP/tojson"
	if [ ! -d "$j" ]; then
		mkdir -p "$j/templates"
		printf 'apiVersion: v2\nname: tojson\nversion: 0.0.0\n' >"$j/Chart.yaml"
		cat >"$j/templates/all.yaml" <<-'EOF'
			{{- $items := list }}
			{{- range $doc := regexSplit "(?m)^---[ \t]*$" (.Files.Get "render.yaml") -1 }}
			{{- $o := fromYaml $doc }}
			{{- if hasKey $o "Error" }}{{ fail (printf "a rendered document is not YAML: %s" (get $o "Error")) }}{{ end }}
			{{- if $o }}{{ $items = append $items $o }}{{ end }}
			{{- end }}
			{{ toJson (dict "items" $items) }}
		EOF
	fi
	cp "$1" "$j/render.yaml"
	"$HELM" template j "$j" | grep '^{'
}

# render_variants CHART_DIR OUT_PREFIX [helm args…] — render CHART_DIR once per ci/*-values.yaml into
# OUT_PREFIX.<variant>.json. Fails when any variant does not render.
render_variants() {
	local chart="$1" out="$2" f v
	shift 2
	for f in "${CI_VALUES[@]}"; do
		v="$(basename "$f" -values.yaml)"
		"$HELM" template t "$chart" -f "$chart/ci/$(basename "$f")" "$@" >"$out.$v.yaml" 2>"$out.$v.err" || {
			echo "  $v: $(head -1 "$out.$v.err")"
			return 1
		}
		to_json "$out.$v.yaml" >"$out.$v.json"
	done
}

# The pod templates of a rendered variant, one JSON object per line: {name, component, meta, spec}.
# shellcheck disable=SC2016 # a jq program: $t and $c are jq variables
PODS='.items[] | select(.kind == "Deployment" or .kind == "StatefulSet" or .kind == "Job" or .kind == "DaemonSet" or .kind == "CronJob")
	| (if .kind == "CronJob" then .spec.jobTemplate.spec.template else .spec.template end) as $t
	| {name: (.kind + "/" + .metadata.name), component: ($t.metadata.labels["app.kubernetes.io/component"] // "?"), meta: $t.metadata, spec: $t.spec}'

# ── Lint ────────────────────────────────────────────────────────────────────────────────────────
for f in "${CI_VALUES[@]}"; do
	label="ci/$(basename "$f")"
	if "$HELM" lint "$CHART" --strict -f "$f" >"$TMP/lint.out" 2>&1; then
		ok "helm lint --strict ($label)"
	else
		cat "$TMP/lint.out"
		fail "helm lint --strict failed ($label)"
	fi
done
[ "${#CI_VALUES[@]}" -ge 5 ] || fail "expected the documented variants in $CHART/ci/ (defaults, enterprise, external services, ingress with TLS, existingSecret); found ${#CI_VALUES[@]}"

# ── Render ──────────────────────────────────────────────────────────────────────────────────────
render >"$TMP/default.yaml"
render --set edition=enterprise >"$TMP/enterprise.yaml"
render --set secrets.existingSecret=alethia-instance >"$TMP/existing.yaml"
to_json "$TMP/default.yaml" >"$TMP/default.json"
to_json "$TMP/existing.yaml" >"$TMP/existing.json"

if jq -e '.items[] | select(.kind == "Secret")' "$TMP/default.json" >/dev/null; then
	fail "the chart renders a Secret; the instance Secret is created in the cluster by the secrets Job, or brought by the operator"
else
	ok "no Secret rendered"
fi

# A value under `env:` that looks like an instance secret's name with a literal value would be an
# inline secret. Every manifest name must appear only as an env name backed by valueFrom.
inline="$(jq -r --arg names "$(SECRETS_MANIFEST="$MANIFEST" sh -c '. "$1"; manifest_secrets all' sh "$ROOT/deploy/selfhost/secrets.sh" | tr '\n' ' ')" '
	($names | split(" ") | map(select(. != ""))) as $n
	| [.items[] | .. | objects | select(has("name") and has("value")) | select(.name as $x | $n | index($x)) | .name] | unique | join(" ")' "$TMP/default.json")"
if [ -n "$inline" ]; then fail "instance secrets given a literal value: $inline"; else ok "no instance secret has a literal value"; fi

# The secrets Job's script rides in a ConfigMap; its SPDX header names the licensor's address, which is
# not a domain the instance uses, so the script is read on its own without that line.
hosted="$(jq '.items |= map(if .kind == "ConfigMap" and .metadata.labels["app.kubernetes.io/component"] == "secrets" then del(.data) else . end)' "$TMP/default.json" | grep -F 'alethialabs.io' || true)"
hosted="$hosted$(grep -v '^// SPDX-' "$JOB_SCRIPT" | grep -F 'alethialabs.io' || true)"
if [ -n "$hosted" ]; then
	fail "the render names a hosted domain (alethialabs.io): $(head -3 <<<"$hosted")"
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
render --set images.postgres.digest=sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef >"$TMP/digest.yaml"
if grep -q 'image: "docker.io/library/postgres@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"' "$TMP/digest.yaml"; then
	ok "a digest pins the image (registry/repository@digest, tag ignored)"
else
	fail "images.postgres.digest did not render registry/repository@digest"
fi

# ── Refusals: each must FAIL to render ──────────────────────────────────────────────────────────
refuse() {
	local label="$1"; shift
	if "$HELM" template t "$CHART" "$@" >/dev/null 2>"$TMP/refuse.err"; then
		fail "rendered when it must refuse: $label"
	else
		ok "refuses: $label ($(head -1 "$TMP/refuse.err" | sed 's/^Error: //' | cut -c1-90))"
	fi
}
refuse "no url" --set secrets.existingSecret=s
refuse "image.tag=latest" "${BASE[@]}" --set image.tag=latest
refuse "a third-party image at latest" "${BASE[@]}" --set images.postgres.tag=latest
refuse "a malformed digest" "${BASE[@]}" --set images.runner.digest=sha256:abc
refuse "a non-http url" --set url=ftp://alethia.example.com
refuse "an unknown edition" "${BASE[@]}" --set edition=pro
refuse "an unknown top-level value" "${BASE[@]}" --set busyboxImage=busybox:1.36
refuse "external Postgres without a host" "${BASE[@]}" --set postgres.enabled=false
refuse "external object store without an endpoint" "${BASE[@]}" --set objectStore.enabled=false
refuse "rbac.create=false with no existingSecret (the secrets Job needs its Role)" "${BASE[@]}" --set rbac.create=false
refuse "openfga.enabled with the community edition (its image has no OpenFGA engine)" "${BASE[@]}" --set openfga.enabled=true
refuse "an OpenFGA datastore outside the chart without a host" "${BASE[@]}" --set edition=enterprise --set openfga.enabled=true --set openfga.postgres.enabled=false
refuse "an openfga.storeId that is not a ULID" "${BASE[@]}" --set edition=enterprise --set openfga.enabled=true --set openfga.storeId=alethia

# ── OpenFGA (H9-F1) ─────────────────────────────────────────────────────────────────────────────
render --set edition=enterprise --set openfga.enabled=true --set openfga.storeId=01HVMMBCMGZNT3SED4Z17ECXCA >"$TMP/openfga.yaml"
to_json "$TMP/openfga.yaml" >"$TMP/openfga.json"
# console_env JSON NAME — the console container's literal value of NAME, or "<unset>".
console_env() {
	jq -r --arg n "$2" '[.items[] | select(.kind == "Deployment" and .metadata.labels["app.kubernetes.io/component"] == "console")
		| .spec.template.spec.containers[] | select(.name == "console") | .env[] | select(.name == $n) | .value][0] // "<unset>"' "$1"
}
if jq -e '[.items[] | select((.metadata.labels["app.kubernetes.io/component"] // "") | startswith("openfga"))] | length == 0' "$TMP/default.json" >/dev/null &&
	[ "$(console_env "$TMP/default.json" OPENFGA_API_URL)" = "<unset>" ]; then
	ok "OpenFGA is off by default: nothing rendered, the console not pointed at it"
else
	fail "the default render runs OpenFGA or points the console at it; openfga.enabled defaults to false"
fi
# openfga_wiring_ok CHART_DIR — with openfga.enabled the console gets OPENFGA_API_URL (the openfga
# Service), and OPENFGA_STORE_ID exactly when openfga.storeId is set.
openfga_wiring_ok() {
	local on="$TMP/ow-on" off="$TMP/ow-nostore"
	"$HELM" template t "$1" "${BASE[@]}" --set edition=enterprise --set openfga.enabled=true --set openfga.storeId=01HVMMBCMGZNT3SED4Z17ECXCA >"$on.yaml" || return 1
	"$HELM" template t "$1" "${BASE[@]}" --set edition=enterprise --set openfga.enabled=true >"$off.yaml" || return 1
	to_json "$on.yaml" >"$on.json" && to_json "$off.yaml" >"$off.json" || return 1
	[ "$(console_env "$on.json" OPENFGA_API_URL)" = "http://t-alethia-openfga:8080" ] &&
		[ "$(console_env "$on.json" OPENFGA_STORE_ID)" = "01HVMMBCMGZNT3SED4Z17ECXCA" ] &&
		[ "$(console_env "$off.json" OPENFGA_API_URL)" = "http://t-alethia-openfga:8080" ] &&
		[ "$(console_env "$off.json" OPENFGA_STORE_ID)" = "<unset>" ] &&
		jq -e '[.items[] | select(.kind == "Service") | .metadata.name] | index("t-alethia-openfga") != null' "$on.json" >/dev/null
}
if openfga_wiring_ok "$CHART"; then
	ok "openfga.enabled points the console at the in-cluster OpenFGA, and at openfga.storeId once set"
else
	fail "with openfga.enabled the console must get OPENFGA_API_URL (the openfga Service) and OPENFGA_STORE_ID from openfga.storeId"
fi
rm -rf "$TMP/m-openfga"; cp -R "$CHART" "$TMP/m-openfga"
sed -i.bak 's|{{- with .Values.openfga.storeId }}|{{- with .Values.openfga.modelId }}|' "$TMP/m-openfga/templates/_helpers.tpl" && rm -f "$TMP/m-openfga/templates/_helpers.tpl.bak"
if openfga_wiring_ok "$TMP/m-openfga" >/dev/null 2>&1; then
	fail "self-test: the OpenFGA wiring check accepted a chart that never passes openfga.storeId to the console"
else
	ok "self-test: the OpenFGA wiring check catches a console that never gets openfga.storeId"
fi

# ── The manifest's secret set ───────────────────────────────────────────────────────────────────
# chart_secrets_ok MANIFEST [RENDER SERVICES] — the chart's preflight list in RENDER (default: the
# default render) equals the manifest's required entries consumed by one of SERVICES (default:
# CHART_SERVICES), and every secretKeyRef names a manifest entry.
chart_secrets_ok() {
	local manifest="$1" render="${2:-$TMP/default}" services="${3:-$CHART_SERVICES}" want have refs unknown
	want="$(awk -v svcs="$services" '
		BEGIN { n = split(svcs, s, " "); for (i = 1; i <= n; i++) run[s[i]] = 1 }
		/^[[:space:]]*#/ { next }
		$1 == "secret" && $4 == "required" {
			m = split($6, c, ","); for (i = 1; i <= m; i++) if (c[i] in run) { print $2; break }
		}' "$manifest" | sort -u)"
	have="$(sed -n 's/^ *for n in \(.*\); do$/\1/p' "$render.yaml" | tr ' ' '\n' | sed '/^$/d' | sort -u)"
	refs="$(jq -r '.items[] | .. | objects | select(has("secretKeyRef")) | .secretKeyRef.key' "$render.json" | sort -u)"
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
if chart_secrets_ok "$MANIFEST" "$TMP/openfga" "$CHART_SERVICES $OPENFGA_SERVICES"; then
	ok "with openfga.enabled the chart reads exactly the manifest's required secrets for its services and OpenFGA's"
else
	fail "with openfga.enabled the chart's instance secrets differ from deploy/selfhost/secrets.manifest (alethia.instanceSecrets in _helpers.tpl)"
fi
if chart_secrets_ok "$MANIFEST" "$TMP/default" "$CHART_SERVICES $OPENFGA_SERVICES" >/dev/null; then
	fail "self-test: the secret-set comparison accepted a default render that checks no OPENFGA_DB_PASSWORD against OpenFGA's services"
else
	ok "self-test: a render missing OpenFGA's secret is caught when OpenFGA runs"
fi
cp "$MANIFEST" "$TMP/mutated.manifest"
echo "secret ALETHIA_CHECK_MUTANT hex32 required yes app" >>"$TMP/mutated.manifest"
if chart_secrets_ok "$TMP/mutated.manifest" >/dev/null; then
	fail "self-test: the secret-set comparison accepted a manifest with an extra required secret"
else
	ok "self-test: an extra required secret in the manifest is caught"
fi

# ── The secrets Job (D1) ────────────────────────────────────────────────────────────────────────
# generators_ok MANIFEST — every generator a required secret uses is implemented by the Job's script,
# and for every generator in MANIFEST the script's value has the same shape as the openssl command's.
generators_ok() {
	local manifest="$1" id cmd want got rc=0 implemented
	implemented="$(node "$JOB_SCRIPT" --generators)"
	for id in $(awk '/^[[:space:]]*#/ { next } $1 == "secret" && $4 == "required" { print $3 }' "$manifest" | sort -u); do
		grep -qx "$id" <<<"$implemented" || { echo "  generator $id: not implemented by files/secrets-job.mjs"; rc=1; }
	done
	for id in $(awk '/^[[:space:]]*#/ { next } $1 == "generator" { print $2 }' "$manifest"); do
		grep -qx "$id" <<<"$implemented" || continue
		cmd="$(sed -n "s/^generator[[:space:]][[:space:]]*${id}[[:space:]][[:space:]]*//p" "$manifest" | head -n 1)"
		want="$(sh -c "$cmd" 2>/dev/null | node "$JOB_SCRIPT" --shape "$id")"
		got="$(node "$JOB_SCRIPT" --generate "$id" | node "$JOB_SCRIPT" --shape "$id")"
		if [ "$want" != "$got" ]; then
			echo "  generator $id: openssl gives $want, the Job gives $got"
			rc=1
		fi
	done
	return "$rc"
}
if generators_ok "$MANIFEST"; then
	ok "the secrets Job generates every manifest generator's shape (compared with openssl)"
else
	fail "files/secrets-job.mjs and deploy/selfhost/secrets.manifest disagree on a generator"
fi
sed 's/^generator hex16 .*/generator hex16           openssl rand -hex 8/' "$MANIFEST" >"$TMP/mutated-gen.manifest"
if generators_ok "$TMP/mutated-gen.manifest" >/dev/null; then
	fail "self-test: the generator comparison accepted a manifest whose hex16 makes 8 bytes"
else
	ok "self-test: a generator of another shape is caught"
fi
{ cat "$MANIFEST"; echo "generator x448-raw openssl genpkey -algorithm X448"; echo "secret ALETHIA_CHECK_MUTANT x448-raw required yes app"; } >"$TMP/mutated-gen2.manifest"
if generators_ok "$TMP/mutated-gen2.manifest" >/dev/null; then
	fail "self-test: the generator comparison accepted a required secret whose generator the Job lacks"
else
	ok "self-test: a generator the Job does not implement is caught"
fi

# secrets_rbac_ok CHART_DIR — the secrets Job's Role may create Secrets, and get and patch only the
# instance Secret: nothing else, on nothing else.
secrets_rbac_ok() {
	"$HELM" template t "$1" "${BASE[@]}" >"$TMP/rbac.yaml" || return 1
	to_json "$TMP/rbac.yaml" | jq -e '
		[.items[] | select(.kind == "Role" and .metadata.labels["app.kubernetes.io/component"] == "secrets")] as $r
		| ($r | length) == 1
		and ($r[0].rules | map({g: .apiGroups, r: .resources, n: (.resourceNames // null), v: (.verbs | sort)}) | sort)
			== ([{g: [""], r: ["secrets"], n: null, v: ["create"]}, {g: [""], r: ["secrets"], n: ["t-instance"], v: ["get", "patch"]}] | sort)' >/dev/null
}
if secrets_rbac_ok "$CHART"; then
	ok "the secrets Job's Role: create Secrets; get and patch only t-instance"
else
	fail "the secrets Job's Role grants more than create, and get/patch on its own Secret (templates/secrets-job.yaml)"
fi
if jq -e '[.items[] | select(.kind == "Job" and .metadata.labels["app.kubernetes.io/component"] == "secrets")] | length == 1' "$TMP/default.json" >/dev/null &&
	jq -e '[.items[] | select(.metadata.labels["app.kubernetes.io/component"] == "secrets")] | length == 0' "$TMP/existing.json" >/dev/null &&
	jq -e '[.items[] | select(.kind == "Job" and .metadata.labels["app.kubernetes.io/component"] == "migrate") | .spec.template.spec.initContainers[].name] | index("wait-for-secrets") != null' "$TMP/default.json" >/dev/null; then
	ok "the secrets Job runs without existingSecret (migrate waits for it), and not with one"
else
	fail "the secrets Job must render exactly when secrets.existingSecret is empty, with the migrate Job waiting for it"
fi
if jq -e '[.items[] | select(.kind == "Job" or .kind == "Secret") | .metadata.annotations // {} | keys[] | select(startswith("helm.sh/hook"))] | length == 0' "$TMP/default.json" >/dev/null &&
	! grep -rqE '\{\{-?[^}]*\blookup\b' "$CHART/templates"; then
	ok "no Helm hook and no lookup"
else
	fail "the chart uses a Helm hook or lookup; both break helm template, Argo CD and the EKS add-on route (H9 D1)"
fi

# ── Properties, each with a mutated chart that must fail it ─────────────────────────────────────
IMAGE_KEYS="$(awk '/^images:/ { in_map = 1; next } in_map && /^[^ #]/ { in_map = 0 } in_map && /^  [A-Za-z]+:$/ { sub(/:$/, ""); print $1 }' "$CHART/values.yaml")"

# P1 — no image string outside the helper: every `image:` in a template is the alethia.image include,
# and only the helper reads .Values.images.
prop_image_helper() {
	local chart="$1" bad
	bad="$(grep -rnE '^[[:space:]]*(- )?image:' "$chart/templates" | grep -vE 'image: \{\{ include "alethia\.image" \(dict "ctx" .*\) \| quote \}\}$' || true)"
	bad="$bad$(grep -rn '\.Values\.images' "$chart/templates" | grep -v '_helpers.tpl' || true)"
	[ -z "$bad" ] || { echo "$bad" | sed 's/^/  /'; return 1; }
}
# P2 — every rendered image comes from images.*: with each images.<k>.registry set to a marker, every
# container image in every variant carries it, and every declared image is used by some variant.
prop_images_from_map() {
	local chart="$1" args=() k used
	for k in $IMAGE_KEYS; do args+=(--set "images.$k.registry=check.invalid/$k"); done
	render_variants "$chart" "$TMP/p2" "${args[@]}" || return 1
	if jq -r "$PODS"' | .spec | (.containers + (.initContainers // []))[] | .image | select(startswith("check.invalid/") | not)' "$TMP"/p2.*.json | grep .; then
		return 1
	fi
	used="$(jq -r "$PODS"' | .spec | (.containers + (.initContainers // []))[] | .image | split("/")[1]' "$TMP"/p2.*.json | sort -u)"
	[ "$used" = "$(sort -u <<<"$IMAGE_KEYS")" ] || { echo "  declared: $(tr '\n' ' ' <<<"$IMAGE_KEYS")"; echo "  rendered: $(tr '\n' ' ' <<<"$used")"; return 1; }
}
# P3 — no secret-shaped key in values.schema.json (M6). The names allowed name a Secret, never hold one.
prop_schema_secrets() {
	jq -r '[paths | select(.[-2] == "properties") | .[-1]] | unique[]' "$1/values.schema.json" |
		grep -iE 'password|passwd|secret|token|credential|apikey|api_key|accesskey|access_key|privatekey|private_key|signingkey|signing_key' |
		grep -vxE 'secrets|existingSecret|imagePullSecrets|secretName' | sed 's/^/  secret-shaped value: /' | grep . && return 1
	return 0
}
# P4 — `global` is accepted: a marketplace's global.azure.* passes the schema.
prop_global() {
	"$HELM" lint "$1" --strict -f "$1/ci/default-values.yaml" --set global.azure.images.console.image=example >"$TMP/p4.out" 2>&1 || { tail -3 "$TMP/p4.out"; return 1; }
}
# P5 — every pod template carries podLabels and podAnnotations (D9).
prop_pod_labels() {
	render_variants "$1" "$TMP/p5" --set podLabels.alethia-check-label=present --set podAnnotations.alethia-check-annotation=present || return 1
	! jq -r "$PODS"' | select(.meta.labels["alethia-check-label"] != "present" or (.meta.annotations // {})["alethia-check-annotation"] != "present") | "  no podLabels/podAnnotations: \(.name)"' "$TMP"/p5.*.json | grep .
}
# P6 — every container, init containers included, has a CPU request (D9; Azure's per-core billing).
prop_cpu_requests() {
	render_variants "$1" "$TMP/p6" || return 1
	! jq -r "$PODS"' | .name as $n | .spec | (.containers + (.initContainers // []))[] | select(.resources.requests.cpu == null) | "  no CPU request: \($n) \(.name)"' "$TMP"/p6.*.json | grep .
}
# P7 — the `restricted` Pod Security Standard (D8) for every pod not in RESTRICTED_EXCEPTIONS, and no
# ServiceAccount token automounted outside AUTOMOUNT_ALLOWED.
prop_restricted() {
	render_variants "$1" "$TMP/p7" || return 1
	! jq -r --arg except "$RESTRICTED_EXCEPTIONS" --arg automount "$AUTOMOUNT_ALLOWED" "$PODS"' |
		select(.component as $c | $except | split(" ") | index($c) | not) |
		.name as $n | .component as $comp | .spec as $p | ($p.securityContext // {}) as $ps |
		(
			(if $p.hostNetwork or $p.hostPID or $p.hostIPC then "host namespaces" else empty end),
			(($p.volumes // [])[] | select(has("hostPath")) | "hostPath volume \(.name)"),
			(if ($p.automountServiceAccountToken != false) and ($automount | split(" ") | index($comp) | not) then "automounts a ServiceAccount token" else empty end),
			(($p.containers + ($p.initContainers // []))[] | (.securityContext // {}) as $s | .name as $c |
				(if $s.privileged == true then "\($c): privileged" else empty end),
				(if $s.allowPrivilegeEscalation != false then "\($c): allowPrivilegeEscalation is not false" else empty end),
				(if (($s.capabilities.drop // []) | index("ALL")) == null then "\($c): does not drop ALL capabilities" else empty end),
				(if ((($s.capabilities.add // []) - ["NET_BIND_SERVICE"]) | length) > 0 then "\($c): adds capabilities" else empty end),
				(if ($s.runAsNonRoot // $ps.runAsNonRoot) != true then "\($c): runAsNonRoot is not true" else empty end),
				(if ($s.runAsUser // $ps.runAsUser) == 0 then "\($c): runs as uid 0" else empty end),
				(if (($s.seccompProfile.type // $ps.seccompProfile.type) | IN("RuntimeDefault", "Localhost")) | not then "\($c): no RuntimeDefault seccomp profile" else empty end)
			)
		) | "  not restricted: \($n) — \(.)"' "$TMP"/p7.*.json | grep .
}

# mutant NAME — a copy of the chart to break one property in.
mutant() { rm -rf "$TMP/m-$1"; cp -R "$CHART" "$TMP/m-$1"; echo "$TMP/m-$1"; }
# msed EXPR FILE — sed -i that behaves alike on GNU and BSD sed, leaving no backup behind.
msed() { sed -i.bak "$1" "$2" && rm -f "$2.bak"; }

# check_prop LABEL FUNCTION MUTANT_DIR MUTATION_LABEL — FUNCTION passes on the chart and fails on MUTANT_DIR.
check_prop() {
	local label="$1" fn="$2" m="$3" mlabel="$4"
	if "$fn" "$CHART"; then ok "$label"; else fail "$label"; fi
	if "$fn" "$m" >/dev/null 2>&1; then
		fail "self-test: '$label' accepted a chart where $mlabel"
	else
		ok "self-test: '$label' catches a chart where $mlabel"
	fi
}

m="$(mutant p1)"
msed 's|image: {{ include "alethia.image" (dict "ctx" . "name" "docs") \| quote }}|image: {{ printf "%s/docs:%s" .Values.images.docs.registry (include "alethia.tag" .) \| quote }}|' "$m/templates/docs.yaml"
check_prop "no image string outside alethia.image" prop_image_helper "$m" "docs builds its image reference itself"

m="$(mutant p2)"
msed 's|image: {{ include "alethia.image" (dict "ctx" . "name" "docs") \| quote }}|image: "ghcr.io/alethialabs-io/docs:1.0.0"|' "$m/templates/docs.yaml"
check_prop "every rendered image comes from images.*" prop_images_from_map "$m" "docs runs a literal image"

m="$(mutant p3)"
jq '.properties.postgres.properties.password = {"type": "string"}' "$CHART/values.schema.json" >"$m/values.schema.json"
check_prop "no secret-shaped key in values.schema.json" prop_schema_secrets "$m" "the schema takes postgres.password"

m="$(mutant p4)"
jq 'del(.properties.global)' "$CHART/values.schema.json" >"$m/values.schema.json"
check_prop "global is accepted" prop_global "$m" "the schema has no global"

m="$(mutant p5)"
msed 's|{{- include "alethia.podMetadata" (dict "ctx" . "component" "docs") \| nindent 6 }}|labels: { app.kubernetes.io/component: docs }|' "$m/templates/docs.yaml"
check_prop "every pod template carries podLabels and podAnnotations" prop_pod_labels "$m" "docs writes its own pod metadata"

m="$(mutant p6)"
awk '/^          resources:$/ { skip = 1; next } skip && /toYaml .Values.docs.resources/ { skip = 0; next } { skip = 0; print }' "$CHART/templates/docs.yaml" >"$m/templates/docs.yaml"
check_prop "every container has a CPU request" prop_cpu_requests "$m" "the docs container has no resources"

m="$(mutant p7)"
msed 's|allowPrivilegeEscalation: false|allowPrivilegeEscalation: true|' "$m/templates/_helpers.tpl"
check_prop "every pod meets the restricted Pod Security Standard${RESTRICTED_EXCEPTIONS:+ (except $RESTRICTED_EXCEPTIONS)}" prop_restricted "$m" "containers may escalate privileges"
m="$(mutant p7b)"
msed 's|automountServiceAccountToken: false|automountServiceAccountToken: true|' "$m/templates/docs.yaml"
if prop_restricted "$m" >/dev/null 2>&1; then
	fail "self-test: the restricted check accepted a docs pod that automounts a ServiceAccount token"
else
	ok "self-test: the restricted check catches a pod that automounts a ServiceAccount token"
fi

m="$(mutant rbac)"
msed 's|verbs: \["get", "patch"\]|verbs: ["get", "patch", "list"]|' "$m/templates/secrets-job.yaml"
if secrets_rbac_ok "$m"; then
	fail "self-test: the secrets RBAC check accepted a Role that may list Secrets"
else
	ok "self-test: the secrets RBAC check catches a Role that may list Secrets"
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
