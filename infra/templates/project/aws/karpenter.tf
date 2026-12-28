# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# The EC2 Spot service-linked role, only when asked. It is account-wide and may already exist, in
# which case creating it again fails.
resource "aws_iam_service_linked_role" "spot" {
  count            = var.ec2_spot_service_role ? 1 : 0
  aws_service_name = "spot.amazonaws.com"
}

# Karpenter's AWS side: the SQS interruption queue and the EventBridge rules that feed it. Nodes
# use the default node group's role.
module "karpenter" {
  # `enable_karpenter` was the WRONG flag on its own (#1772): every argument below reads
  # module.eks[0], so `enable_karpenter = true, provision_eks = false` failed at PLAN with
  # "Invalid index … module.eks is empty tuple" instead of simply provisioning nothing. Karpenter
  # is a node autoscaler for a cluster — without one there is nothing for it to scale.
  count   = var.enable_karpenter && var.provision_eks ? 1 : 0
  source  = "terraform-aws-modules/eks/aws//modules/karpenter"
  version = "21.30.2"

  cluster_name = try(module.eks[0].eks_cluster_id, null) != null ? module.eks[0].eks_cluster_id : ""

  queue_name                = local.karpenter_queue_name
  queue_managed_sse_enabled = true

  node_iam_role_arn    = try(module.eks[0].node_iam_role_arn, null) != null ? module.eks[0].node_iam_role_arn : ""
  create_node_iam_role = false

  # This submodule builds NO controller role. The Karpenter controller's identity is the template's
  # own IRSA role, module.irsa_karpenter in irsa.tf (trusted for karpenter:karpenter through the
  # cluster's OIDC provider), which the Karpenter Application annotates onto its service account.
  # Module v21 dropped the submodule's IRSA inputs (`irsa_oidc_provider_arn`,
  # `irsa_namespace_service_accounts`) and made EKS Pod Identity its default, with
  # `create_pod_identity_association = true`. That association is only built alongside a
  # submodule-created role, so with `create_iam_role = false` it is not built either way; it is set
  # false here so the controller's identity stays IRSA by statement, not by a coupling inside the
  # module. Moving Karpenter to Pod Identity is a separate change: it needs the eks-pod-identity-agent
  # add-on and a role trusting pods.eks.amazonaws.com.
  create_iam_role                 = false
  create_pod_identity_association = false
  iam_role_use_name_prefix        = false

  # The node role already has an access entry from the default node group, so the submodule must not
  # create a second one.
  create_access_entry = false
}

# The Karpenter NodePool the runner renders after the cluster is up (#5527). Nothing here builds an
# AWS resource: the NodePool is a Kubernetes object, so the values travel to the runner through the
# `karpenter_nodepool` output (outputs.tf) and packages/core/provisioner/karpenter.go applies them.
# They are gathered in one local so the output and its precondition read one value.
locals {
  karpenter_nodepool = {
    capacity_types      = var.karpenter_capacity_types
    architectures       = var.karpenter_architectures
    instance_categories = var.karpenter_instance_categories
    instance_families   = var.karpenter_instance_families
    cpu_limit           = var.karpenter_cpu_limit
    labels              = var.karpenter_node_labels
    taints              = var.karpenter_node_taints
  }

  # Families whose name starts with none of the chosen categories. Karpenter ANDs the two
  # requirements, so a family outside every category ("c7g" against the default ["t", "m"]) leaves
  # the NodePool with no instance type it can launch — a pool that looks healthy and never scales.
  karpenter_families_outside_categories = length(var.karpenter_instance_categories) == 0 ? [] : [
    for f in var.karpenter_instance_families : f
    if !anytrue([for c in var.karpenter_instance_categories : startswith(f, c)])
  ]

  # The arm64 (Graviton) NodePool (#5534): the default pool's settings with its own architecture,
  # families and CPU limit. Null when it is not configured, so a cluster that sets nothing renders no
  # such pool. The output carries only the user's values: the runner adds the platform taint
  # alethia.io/arch=arm64:NoSchedule after it has validated them (provisioner/karpenter.go).
  karpenter_arm64_nodepool = var.karpenter_arm64_nodepool == null ? null : {
    capacity_types      = var.karpenter_capacity_types
    architectures       = ["arm64"]
    instance_categories = var.karpenter_instance_categories
    instance_families   = var.karpenter_arm64_nodepool.instance_families
    cpu_limit           = var.karpenter_arm64_nodepool.cpu_limit
    labels              = var.karpenter_node_labels
    taints              = var.karpenter_node_taints
  }

  karpenter_arm64_families_outside_categories = var.karpenter_arm64_nodepool == null || length(var.karpenter_instance_categories) == 0 ? [] : [
    for f in var.karpenter_arm64_nodepool.instance_families : f
    if !anytrue([for c in var.karpenter_instance_categories : startswith(f, c)])
  ]
}
