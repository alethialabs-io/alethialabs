# shellcheck shell=bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Helpers shared by leg L4 (.github/workflows/selfhost-helm.yml: scripts/ci/selfhost-helm.sh and
# selfhost-helm-lifecycle.sh) and by the kubernetes adapter of scripts/ci/selfhost-assert.sh.
# Sourced after scripts/ci/selfhost-lib.sh, never executed. CI only: every caller runs against a
# throwaway kind cluster on a GitHub-hosted runner.
#
# The chart under test is a PACKAGED artefact, never the tree's directory (editions spec H9 §1.4
# item 2): CHART_SOURCE=package runs `helm package` of deploy/helm/alethia (a pull request, or a
# dispatch without a version), CHART_SOURCE=oci installs oci://ghcr.io/alethialabs-io/charts/alethia
# at CHART_VERSION (a release tag, or a dispatch naming a release).
#
# Nothing here prints a secret value. k8s_mask registers every value of the instance Secret with the
# Actions log masker; values read for a probe travel in environment variables, never in argv.
#
# Env: NAMESPACE (default alethia) · RELEASE (default ci) · URL (default http://localhost:3000, the
#      console port-forward) · HELM_TIMEOUT (default 10m) · CHART_SOURCE (package|oci, default
#      package) · CHART_VERSION (the OCI chart's version; required for oci) · OCI_CHART (default
#      oci://ghcr.io/alethialabs-io/charts/alethia) · CHART_IMAGE_TAG (package only: the platform
#      release PR's candidate, see below)
#
# CHART_IMAGE_TAG. On the platform release PR the packaged chart's appVersion is the version being
# released, whose images do not exist until the release merges. selfhost-helm.yml then sets this to
# the commit tag the release candidate's images carry (scripts/ci/selfhost-release-versions.sh, THE
# RELEASE CANDIDATE) and the packaged chart is installed with `image.tag` at it: the chart's own
# fallback for every Alethia image, so the same digests release-platform.yml will tag `:<version>`
# run, and the release's version label is that tag (a compose archive made at it restores into it).
# It never applies to an OCI chart: a published chart runs the digests it was stamped with.

NAMESPACE="${NAMESPACE:-alethia}"
RELEASE="${RELEASE:-ci}"
URL="${URL:-http://localhost:3000}"
HELM_TIMEOUT="${HELM_TIMEOUT:-10m}"
CHART_SOURCE="${CHART_SOURCE:-package}"
CHART_VERSION="${CHART_VERSION:-}"
OCI_CHART="${OCI_CHART:-oci://ghcr.io/alethialabs-io/charts/alethia}"
FULLNAME="$RELEASE-alethia"
INSTANCE_SECRET="$RELEASE-instance"
K8S_S3_PORT="${K8S_S3_PORT:-18333}"

# k ARGS… — kubectl in the release's namespace.
k() { kubectl -n "$NAMESPACE" "$@"; }

# chart_app_version CHART_DIR — the chart's appVersion (the platform release its images run at).
chart_app_version() {
	sed -n 's/^appVersion:[[:space:]]*"\{0,1\}\([^"#[:space:]]*\)"\{0,1\}.*/\1/p' "$1/Chart.yaml" | head -n 1
}

# chart_ref — set CHART (and CHART_ARGS, the flags that pin it) to the packaged chart under test.
# package: `helm package` of the tree into $RUNNER_TEMP, once per job. oci: the published chart at
# CHART_VERSION, by version.
chart_ref() {
	case "$CHART_SOURCE" in
		package)
			local out="${RUNNER_TEMP:-/tmp}/selfhost-chart"
			if [ -z "${CHART_PACKAGED:-}" ]; then
				rm -rf "$out"
				mkdir -p "$out"
				helm package "$ROOT/deploy/helm/alethia" --destination "$out" >/dev/null
				CHART_PACKAGED="$(find "$out" -maxdepth 1 -name 'alethia-*.tgz' | head -n 1)"
				[ -n "$CHART_PACKAGED" ] || ci_fail "helm package wrote no alethia-*.tgz"
			fi
			CHART="$CHART_PACKAGED"
			CHART_ARGS=()
			if [ -n "${CHART_IMAGE_TAG:-}" ]; then
				case "$CHART_IMAGE_TAG" in *[!A-Za-z0-9._-]* | latest) ci_fail "CHART_IMAGE_TAG is not a release candidate's image tag: '$CHART_IMAGE_TAG'" ;; esac
				CHART_ARGS=(--set-string "image.tag=$CHART_IMAGE_TAG")
			fi
			;;
		oci)
			[ -n "$CHART_VERSION" ] || ci_fail "CHART_SOURCE=oci needs CHART_VERSION"
			CHART="$OCI_CHART"
			CHART_ARGS=(--version "$CHART_VERSION")
			;;
		*) ci_fail "CHART_SOURCE is package or oci, not '$CHART_SOURCE'" ;;
	esac
}

# oci_chart_exists VERSION — succeeds when the published chart has VERSION (anonymous, as an
# operator pulls it).
oci_chart_exists() {
	helm show chart "$OCI_CHART" --version "$1" >/dev/null 2>&1
}

# restricted_namespace — (re)create NAMESPACE enforcing the `restricted` Pod Security Standard, and
# prove the admission controller enforces it: a privileged pod must be refused by the server.
restricted_namespace() {
	kubectl create namespace "$NAMESPACE" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
	kubectl label namespace "$NAMESPACE" --overwrite \
		pod-security.kubernetes.io/enforce=restricted \
		pod-security.kubernetes.io/enforce-version=latest \
		pod-security.kubernetes.io/warn=restricted \
		pod-security.kubernetes.io/audit=restricted >/dev/null
	local out
	if out="$(k run psa-probe --image=registry.k8s.io/pause:3.10 --restart=Never --dry-run=server \
		--overrides='{"spec":{"containers":[{"name":"psa-probe","image":"registry.k8s.io/pause:3.10","securityContext":{"privileged":true}}]}}' 2>&1)"; then
		ci_fail "namespace $NAMESPACE admitted a privileged pod: Pod Security admission is not enforcing restricted"
	fi
	grep -q 'violates PodSecurity' <<<"$out" || ci_fail "a privileged pod was refused, but not by Pod Security admission: $out"
	ci_pass "namespace $NAMESPACE enforces the restricted Pod Security Standard (a privileged pod is refused)"
}

# no_hand_made_secret — the namespace holds no Secret before the install, so whatever the chart runs
# on is what its secrets Job generated.
no_hand_made_secret() {
	local n
	n="$(k get secrets -o name | wc -l)"
	[ "$n" -eq 0 ] || ci_fail "namespace $NAMESPACE already holds $n Secret(s) before the install: $(k get secrets -o name | tr '\n' ' ')"
}

# helm_install — install the chart under test (chart_ref) into the restricted
# namespace with no Secret made by hand: the chart's secrets Job generates the instance Secret.
helm_install() {
	chart_ref
	restricted_namespace
	no_hand_made_secret
	ci_log "helm install $RELEASE from $CHART ${CHART_ARGS[*]:-} (namespace $NAMESPACE, restricted, no Secret made by hand)"
	helm install "$RELEASE" "$CHART" "${CHART_ARGS[@]}" --namespace "$NAMESPACE" \
		--set-string url="$URL" \
		--set ingress.enabled=false \
		--wait --timeout "$HELM_TIMEOUT"
	k get pods -o wide
	instance_secret_is_generated
	k8s_mask
}

# instance_secret_is_generated — the instance Secret exists and is not a Helm object: the secrets Job
# made it (a Helm-made Secret would be deleted by `helm uninstall`, with the credential key in it).
instance_secret_is_generated() {
	local owner
	k get secret "$INSTANCE_SECRET" >/dev/null 2>&1 || ci_fail "no instance Secret $INSTANCE_SECRET after the install"
	owner="$(k get secret "$INSTANCE_SECRET" -o 'jsonpath={.metadata.annotations.meta\.helm\.sh/release-name}')"
	[ -z "$owner" ] || ci_fail "secret/$INSTANCE_SECRET is a Helm object (release $owner), so helm uninstall would delete it"
	ci_pass "secret/$INSTANCE_SECRET was generated in the cluster by the secrets Job ($(k get secret "$INSTANCE_SECRET" -o go-template='{{len .data}}') keys)"
}

# k8s_secret_value KEY — KEY's value in the instance Secret, on stdout for a caller that stores it.
k8s_secret_value() {
	k get secret "$INSTANCE_SECRET" -o "go-template={{index .data \"$1\" | base64decode}}"
}

# k8s_mask — register every value of the instance Secret with the Actions log masker (a no-op
# outside Actions, or before the Secret exists).
k8s_mask() {
	[ -n "${GITHUB_ACTIONS:-}" ] || return 0
	local v
	# shellcheck disable=SC2016  # a go template, not a shell expansion
	while IFS= read -r v; do
		[ -z "$v" ] || printf '::add-mask::%s\n' "$v"
	done < <(k get secret "$INSTANCE_SECRET" -o 'go-template={{range $k, $v := .data}}{{$v | base64decode}}{{"\n"}}{{end}}' 2>/dev/null || true)
}

# k8s_pg_env NAME — a plain env value of the Postgres container (POSTGRES_USER, POSTGRES_DB).
k8s_pg_env() {
	k get statefulset "$FULLNAME-postgres" -o "jsonpath={.spec.template.spec.containers[?(@.name==\"postgres\")].env[?(@.name==\"$1\")].value}"
}

# k8s_psql SQL — run SQL in the application database through the Postgres pod's local socket and
# print the bare result.
k8s_psql() {
	k exec -i "statefulset/$FULLNAME-postgres" -c postgres -- \
		psql -v ON_ERROR_STOP=1 -X -q -tA -U "$(k8s_pg_env POSTGRES_USER)" -d "$(k8s_pg_env POSTGRES_DB)" -c "$1"
}

# k8s_s3 ARGS… — the AWS CLI against the release's bundled object store, through a port-forward to
# its pod (the store has no other route off the cluster). The keys travel as environment variables.
k8s_s3() {
	local pf rc=0 waited=0
	k port-forward "pod/$FULLNAME-seaweedfs-0" "$K8S_S3_PORT:8333" >/dev/null 2>&1 &
	pf=$!
	until curl -s -o /dev/null "http://127.0.0.1:$K8S_S3_PORT/"; do
		if ! kill -0 "$pf" 2>/dev/null || [ "$waited" -ge 30 ]; then
			kill "$pf" 2>/dev/null || true
			ci_fail "no port-forward to the object store (pod/$FULLNAME-seaweedfs-0:8333)"
		fi
		sleep 1
		waited=$((waited + 1))
	done
	AWS_ACCESS_KEY_ID="$(k8s_secret_value ALETHIA_STORAGE_ACCESS_KEY_ID)" \
		AWS_SECRET_ACCESS_KEY="$(k8s_secret_value ALETHIA_STORAGE_SECRET_ACCESS_KEY)" \
		docker run --rm -i --network host \
		-e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION=us-east-1 \
		"$S3_CLI_IMAGE" --endpoint-url "http://127.0.0.1:$K8S_S3_PORT" "$@" || rc=$?
	kill "$pf" 2>/dev/null || true
	wait "$pf" 2>/dev/null || true
	return "$rc"
}

# k8s_workloads — one line per container of the release's pods, in the shape selfhost-assert.sh's
# restart check reads: name restarts status exit-code restart-policy. A Job's pods and every init
# container are one-shots (policy `no`: they must have exited 0, or still be running); every other
# container must be running and Ready (`running`).
k8s_workloads() {
	k get pods -l "app.kubernetes.io/instance=$RELEASE" -o json | jq -r '
		.items[] | . as $p
		| (($p.metadata.ownerReferences // []) | any(.kind == "Job")) as $job
		| ($p.status.phase) as $phase
		| ( ($p.status.initContainerStatuses // [])[] | . as $c
		    | (if $c.state.terminated then "exited" elif $c.state.running then "running" else "waiting" end) as $s
		    | "\($p.metadata.name)/\($c.name) \($c.restartCount) \($s) \($c.state.terminated.exitCode // 0) no" ),
		  ( ($p.status.containerStatuses // [])[] | . as $c
		    | if $job then
		        (if $phase == "Succeeded" then "exited 0" elif $phase == "Failed" then "exited \($c.state.terminated.exitCode // 1)" else "running 0" end) as $s
		        | "\($p.metadata.name)/\($c.name) \($c.restartCount) \($s) no"
		      else
		        (if ($c.state.running and $c.ready) then "running" elif $c.state.running then "not-ready" elif $c.state.waiting then "waiting:\($c.state.waiting.reason)" else "terminated" end) as $s
		        | "\($p.metadata.name)/\($c.name) \($c.restartCount) \($s) 0 always"
		      end )'
}

# k8s_console_port_forward — make sure a port-forward to the console Service serves URL's port. A
# port-forward is bound to one pod, so it dies with that pod (a restore or an upgrade replaces it);
# this starts a new one when the last has gone. Sets K8S_PF_PID.
k8s_console_port_forward() {
	if [ -n "${K8S_PF_PID:-}" ] && kill -0 "$K8S_PF_PID" 2>/dev/null; then
		return 0
	fi
	local port="${URL##*:}"
	port="${port%%/*}"
	k port-forward "svc/$FULLNAME-console" "$port:3000" >/dev/null 2>&1 &
	K8S_PF_PID=$!
	sleep 2
}

# k8s_console_port_forward_stop — stop the console port-forward, if one runs.
k8s_console_port_forward_stop() {
	[ -z "${K8S_PF_PID:-}" ] || kill "$K8S_PF_PID" 2>/dev/null || true
	K8S_PF_PID=""
}

# k8s_diagnostics — the release's pods, the namespace's events, and for each pod its container states
# and the tail of its logs, for a failed step. Logs of a throwaway CI instance; no Secret is printed.
k8s_diagnostics() {
	ci_log "diagnostics: namespace $NAMESPACE"
	k get pods -o wide || true
	k get events --sort-by=.lastTimestamp | tail -n 40 || true
	local pod
	for pod in $(k get pods -o name 2>/dev/null); do
		ci_log "diagnostics: $pod"
		# State, last termination (exit code, reason) and probe failures.
		k describe "$pod" | sed -n '/^Init Containers:/,/^Conditions:/p' || true
		# A Go service that dies through glog.Fatal prints one F-line and then every goroutine's
		# stack, so a plain tail shows only stacks. Print the log levels first, then the tail.
		ci_log "diagnostics: $pod — warning, error and fatal lines (this and the previous container)"
		{
			k logs "$pod" --all-containers --previous 2>/dev/null || true
			k logs "$pod" --all-containers 2>/dev/null || true
		} | grep -E '^[WEF][0-9]{4} |panic|[Ff]atal|level=(error|ERROR)|"level":"(error|ERROR)"' | tail -n 40 || true
		ci_log "diagnostics: $pod — log tail"
		k logs "$pod" --all-containers --tail 80 2>/dev/null | grep -vE '^(goroutine |	|created by |$)' | tail -n 60 || true
	done
}

# k8s_diagnostics_on_failure — an EXIT trap: the diagnostics when the script is exiting non-zero, and
# the console port-forward stopped either way.
k8s_diagnostics_on_failure() {
	local rc=$?
	[ "$rc" -eq 0 ] || k8s_diagnostics
	k8s_console_port_forward_stop
	return "$rc"
}

# vsort [-r] — sort release tags on stdin as releases (a pre-release below its release), uniquely;
# -r for highest first. The same ordering as scripts/ci/selfhost-release-versions.sh.
vsort() {
	sed 's/-/~/' | sort -uV ${1:+"$1"} | sed 's/~/-/'
}

# previous_oci_chart VERSION — the highest platform release below VERSION whose chart is published
# as OCI, or nothing. Releases cut before EDN-H9c published no chart.
previous_oci_chart() {
	local tag="v$1" cand
	for cand in $(git ls-remote --tags --refs "https://github.com/${GITHUB_REPOSITORY:-alethialabs-io/alethialabs}.git" 'v*' |
		sed 's|.*refs/tags/||' | { cat; echo "$tag"; } | vsort |
		sed "/^$(printf '%s' "$tag" | sed 's/[.]/\\./g')\$/,\$d" | vsort -r); do
		if oci_chart_exists "${cand#v}"; then
			printf '%s\n' "${cand#v}"
			return 0
		fi
	done
}
