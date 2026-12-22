#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The cloud stand-ins the kind platform-layer run needs (platform-kind.yml, test/e2e/t1_platform.go).
#
# USAGE
#   kind-platform-stubs.sh mirror-watch <minutes> <log>
#       In the background: for <minutes>, every kind node container that appears gets a containerd
#       hosts.toml sending docker.io pulls through mirror.gcr.io. Returns at once; the watcher logs
#       to <log>.
#   kind-platform-stubs.sh lb <log>
#       In the background: run cloud-provider-kind (must be on PATH), which gives every
#       LoadBalancer Service in every kind cluster an address. Returns at once; logs to <log>.
#   kind-platform-stubs.sh hosts-toml
#       Print the hosts.toml mirror-watch writes (for review and the self-test).
#   kind-platform-stubs.sh --self-test
#
# WHY EACH ONE.
#   · The LB. ingress-nginx and traefik are catalog add-ons whose controller Service is type
#     LoadBalancer, and ArgoCD reports such a Service Progressing until it has an ingress address.
#     On a cloud the cloud's LB controller assigns one; on kind nothing does, so without a stand-in
#     two add-ons that work would red the run. cloud-provider-kind (sigs.k8s.io/cloud-provider-kind,
#     a Kubernetes SIG project) is that stand-in: it implements the LoadBalancer half of a cloud
#     controller for kind.
#   · The mirror. The runner creates the kind cluster itself (T1 drives the real runner), so the node
#     exists only mid-test, and the ~19 add-on charts pull their images through the node's containerd,
#     which does NOT read the host daemon's registry-mirrors (.github/actions/dockerhub-mirror covers
#     only the daemon). Anonymous Docker Hub pulls from GitHub-hosted runners are rate-limited (#9508).
#     kind node images set containerd's `config_path = "/etc/containerd/certs.d"`, which is read per
#     pull, so writing the hosts file into a running node takes effect without a restart. A miss on
#     the mirror falls back to Docker Hub itself (the `server` line), so it is never worse than before.
#
# Neither changes what is installed: same charts, same values, same image references.

set -euo pipefail

hosts_toml() {
  cat <<'TOML'
server = "https://registry-1.docker.io"

[host."https://mirror.gcr.io"]
  capabilities = ["pull", "resolve"]
TOML
}

# mirror_node <container> — write the hosts file into one kind node; say whether config_path is set.
mirror_node() {
  local node="$1"
  hosts_toml | docker exec -i "$node" sh -c 'mkdir -p /etc/containerd/certs.d/docker.io && cat > /etc/containerd/certs.d/docker.io/hosts.toml'
  if docker exec "$node" grep -q 'config_path' /etc/containerd/config.toml 2>/dev/null; then
    echo "mirror: $node — docker.io pulls go through mirror.gcr.io"
  else
    echo "::warning title=kind mirror::$node's containerd has no config_path, so the docker.io mirror is NOT in effect (pulls go to Docker Hub directly)"
  fi
}

mirror_watch() {
  local minutes="$1" seen="" node deadline
  deadline=$(($(date +%s) + minutes * 60))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    for node in $(docker ps --filter label=io.x-k8s.kind.cluster --format '{{.Names}}' 2>/dev/null); do
      case " $seen " in *" $node "*) continue ;; esac
      # A node that is still starting may refuse exec; retry it on the next pass.
      if mirror_node "$node"; then seen="$seen $node"; fi
    done
    sleep 2
  done
}

case "${1:-}" in
  mirror-watch)
    [ $# -eq 3 ] || { echo "usage: $0 mirror-watch <minutes> <log>" >&2; exit 2; }
    nohup bash "$0" _mirror-watch "$2" >"$3" 2>&1 &
    echo "mirror-watch started (pid $!, log $3)"
    ;;
  _mirror-watch) mirror_watch "$2" ;;
  lb)
    [ $# -eq 2 ] || { echo "usage: $0 lb <log>" >&2; exit 2; }
    command -v cloud-provider-kind >/dev/null || { echo "::error::cloud-provider-kind is not on PATH" >&2; exit 1; }
    nohup cloud-provider-kind >"$2" 2>&1 &
    echo "cloud-provider-kind started (pid $!, log $2)"
    ;;
  hosts-toml) hosts_toml ;;
  --self-test)
    # The hosts file must name the mirror with pull+resolve and keep Docker Hub as the fallback
    # server; a typo here would silently send every pull to Docker Hub. The exit code is the test.
    out="$(hosts_toml)"
    grep -qx 'server = "https://registry-1.docker.io"' <<<"$out"
    grep -qx '\[host."https://mirror.gcr.io"\]' <<<"$out"
    grep -qx '  capabilities = \["pull", "resolve"\]' <<<"$out"
    if bash "$0" bogus >/dev/null 2>&1; then echo "self-test: an unknown subcommand must fail" >&2; exit 1; fi
    echo "kind-platform-stubs self-test: ok"
    ;;
  *)
    echo "usage: $0 mirror-watch <minutes> <log> | lb <log> | hosts-toml | --self-test" >&2
    exit 2
    ;;
esac
