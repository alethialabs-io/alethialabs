# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# The core add-ons go through the cluster module; the EBS CSI driver is a resource of its own.
#
# Every add-on takes the most recent version EKS publishes for the cluster's Kubernetes version, so a
# plan shows an add-on upgrade whenever a new build is published. Conflicts with fields already on
# the cluster are overwritten when an add-on is created.

locals {
  cluster_addons = {
    coredns = {
      most_recent                 = true
      resolve_conflicts_on_create = "OVERWRITE"
    }
    kube-proxy = {
      most_recent                 = true
      resolve_conflicts_on_create = "OVERWRITE"
    }
    # Created before the node groups, so nodes join with the CNI already running under its own role.
    # Network policy enforcement is on; the add-on's schema wants the value as a string.
    vpc-cni = {
      most_recent                 = true
      before_compute              = true
      resolve_conflicts_on_create = "OVERWRITE"
      service_account_role_arn    = module.vpc_cni_irsa.iam_role_arn
      configuration_values        = jsonencode({ enableNetworkPolicy = "true" })
    }
  }
}

data "aws_eks_addon_version" "ebs_csi" {
  addon_name         = "aws-ebs-csi-driver"
  kubernetes_version = var.eks_cluster_version
  most_recent        = true
}

resource "aws_eks_addon" "ebs-csi" {
  cluster_name             = module.eks.cluster_name
  addon_name               = "aws-ebs-csi-driver"
  addon_version            = data.aws_eks_addon_version.ebs_csi.version
  service_account_role_arn = module.irsa-ebs-csi.iam_role_arn

  # The driver stamps these tags on every volume it creates.
  configuration_values = jsonencode({
    controller = {
      extraVolumeTags = var.eks_tags
    }
  })

  resolve_conflicts_on_create = "OVERWRITE"

  tags = merge(var.eks_tags, { eks_addon = "ebs_csi" })

  # The controller runs on nodes, so the add-on is created once the node groups exist.
  depends_on = [module.eks]
}
