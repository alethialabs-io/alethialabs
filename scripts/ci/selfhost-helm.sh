#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Install CI, leg L4: install the PACKAGED Helm chart on the kind cluster the workflow made, the way
# an operator does, and assert exactly what leg L3 asserts of a compose install. Used by
# .github/workflows/selfhost-helm.yml. CI only: it needs kubectl pointed at a throwaway cluster.
#
#   scripts/ci/selfhost-helm.sh
#
# The bar (editions spec H9 §1.4 item 2):
#   - the chart is the packaged artefact (CHART_SOURCE, selfhost-helm-lib.sh): `helm package` of the
#     tree for a pull request, the published OCI chart at the release for a tag;
#   - the namespace enforces the `restricted` Pod Security Standard, and a privileged pod is shown to
#     be refused there, so a pod that misses the profile fails the install instead of passing unseen;
#   - no Secret is made by hand: the namespace holds none before the install, and the instance Secret
#     afterwards is the one the chart's secrets Job generated (not a Helm object);
#   - the L3 assertions through the shared scripts/ci/selfhost-assert.sh --kubernetes: health, the
#     bundled runner online within 120 s, the MCP discovery chain, no container restarted.
#
# Env: see scripts/ci/selfhost-helm-lib.sh (NAMESPACE, RELEASE, URL, HELM_TIMEOUT, CHART_SOURCE,
#      CHART_VERSION) · MAX_RESTARTS for the assert (default 0)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
# shellcheck source=scripts/ci/selfhost-lib.sh
. scripts/ci/selfhost-lib.sh
# shellcheck source=scripts/ci/selfhost-helm-lib.sh
. scripts/ci/selfhost-helm-lib.sh

MAX_RESTARTS="${MAX_RESTARTS:-0}"

trap k8s_diagnostics_on_failure EXIT

helm_install
bash scripts/ci/selfhost-assert.sh --kubernetes --max-restarts "$MAX_RESTARTS"
ci_pass "the packaged chart installs into a restricted namespace with no Secret made by hand, and passes the L3 assertions"
