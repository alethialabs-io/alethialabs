# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The managed Civo Kubernetes cluster. Civo runs the control plane at no charge; only the pool's
# nodes are billed (https://www.civo.com/pricing).
#
# Choices, each from Civo's own documentation (https://www.civo.com/docs/kubernetes/create-a-cluster):
#   - cluster_type "k3s": Civo documents Talos support on its managed service as being deprecated.
#   - cni "cilium": Civo documents Flannel, its default CNI, as being deprecated.
#   - applications is NOT set. Alethia installs its own ingress and metrics-server through ArgoCD
#     (infra/templates/argocd/). Measured on the floor proof of 2026-12-27: a cluster created with
#     no applications gets neither Traefik nor metrics-server, while the removal string
#     "-traefik2-nodeport,-metrics-server" left a metrics-server running, which would collide with
#     the platform's own (one APIService, two owners).
#   - write_kubeconfig is left false, so the admin kubeconfig is NOT written into state. The runner
#     reads a fresh one from the Civo API at configure time (packages/core/cloud/civo_provider.go).

locals {
  # "<project>-<environment>": the cluster, its network and firewall, the stem of every other name,
  # and the `cluster` label on every node. A Kubernetes label value is at most 63 characters, so a
  # longer name could not label its nodes. Such a name is cut to 55 characters, trailing separators
  # dropped, and given "-" and the first 7 hex characters of the full name's sha256: at most 63,
  # ending in a letter or digit as a label value must. A name that fits is used as it is, so no
  # existing cluster is renamed.
  cluster_name_full = "${var.project_name}-${var.environment}"
  cluster_name      = length(local.cluster_name_full) <= 63 ? local.cluster_name_full : format("%s-%s", replace(substr(local.cluster_name_full, 0, 55), "/[-._]+$/", ""), substr(sha256(local.cluster_name_full), 0, 7))

  # Platform base labels. `cluster` is the label a teardown sweep scopes on, so classification
  # labels are merged in UNDER it (base on the merge RHS) and can never shadow it.
  base_labels    = { cluster = local.cluster_name }
  default_labels = merge(var.classification_tags, local.base_labels)

  # The cluster carries no `tags`. Measured on the floor proof of 2026-12-27: the Civo API accepts
  # them on create and on update and returns none, so the attribute changed nothing and showed as a
  # change on every plan. The sweep handles live on the nodes as Kubernetes labels (the pool's
  # `labels` below, read back on the node) and in the cluster name.
}

resource "civo_kubernetes_cluster" "this" {
  name               = local.cluster_name
  region             = var.region
  network_id         = local.network_id
  firewall_id        = civo_firewall.this.id
  cluster_type       = "k3s"
  cni                = "cilium"
  kubernetes_version = var.kubernetes_version != "" ? var.kubernetes_version : null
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
