# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The managed Civo Kubernetes cluster. Civo runs the control plane at no charge; only the pool's
# nodes are billed (https://www.civo.com/pricing).
#
# Choices, each from Civo's own documentation (https://www.civo.com/docs/kubernetes/create-a-cluster):
#   - cluster_type "k3s": Civo documents Talos support on its managed service as being deprecated.
#   - cni "cilium": Civo documents Flannel, its default CNI, as being deprecated.
#   - applications: Civo installs Traefik (NodePort) and metrics-server by default. Alethia installs
#     its own ingress and metrics-server through ArgoCD (infra/templates/argocd/), so both defaults
#     are removed; a second ingress controller would race the platform's for every Ingress.
#   - write_kubeconfig is left false, so the admin kubeconfig is NOT written into state. The runner
#     reads a fresh one from the Civo API at configure time (packages/core/cloud/civo_provider.go).

locals {
  cluster_name = "${var.project_name}-${var.environment}"

  # Platform base labels. `cluster` is the label a teardown sweep scopes on, so classification
  # labels are merged in UNDER it (base on the merge RHS) and can never shadow it.
  base_labels    = { cluster = local.cluster_name }
  default_labels = merge(var.classification_tags, local.base_labels)

  # Civo resources carry free-form string tags, not key/value labels. Render each label as
  # `key=value` so the sweep handles survive on the cluster object itself.
  cluster_tags = join(" ", sort([for k, v in local.default_labels : "${k}=${v}"]))
}

resource "civo_kubernetes_cluster" "this" {
  name               = local.cluster_name
  region             = var.region
  network_id         = local.network_id
  firewall_id        = civo_firewall.this.id
  cluster_type       = "k3s"
  cni                = "cilium"
  kubernetes_version = var.kubernetes_version != "" ? var.kubernetes_version : null
  applications       = "-traefik2-nodeport,-metrics-server"
  tags               = local.cluster_tags
  write_kubeconfig   = false

  pools {
    label      = "${local.cluster_name}-default"
    size       = var.civo_node_size
    node_count = var.worker_count
    labels     = local.default_labels
  }

  timeouts {
    create = "30m"
    update = "30m"
    delete = "30m"
  }
}
