# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# The cluster, its OIDC provider, secrets key, log group, security groups, the core add-ons, the
# access entries and the managed node groups, all through one call. The call's label, source and
# version decide the state addresses of everything beneath it; the Karpenter submodule the root
# calls is pinned to the same version, so bump both together.

# The upgrade policy, in a local so module_eks.tftest.hcl can pin it: a test cannot read the cluster
# resource inside the upstream module. Always stated, never left to the EKS API default (EXTENDED).
locals {
  upgrade_policy = {
    support_type = var.eks_support_type
  }
}

module "eks" {
  source  = "terraform-aws-modules/eks/aws"
  version = "21.30.2"

  name               = var.eks_cluster_name
  kubernetes_version = var.eks_cluster_version

  # Standard support unless the caller chose extended (variables.tf, eks_support_type).
  upgrade_policy = local.upgrade_policy

  # The cluster role is "<cluster>-cluster": an exact name, or that name and a dash as a prefix.
  iam_role_use_name_prefix = !var.allow_long_names

  # Stated, so access entries work whatever the module's default becomes.
  authentication_mode = "API_AND_CONFIG_MAP"

  endpoint_private_access      = true
  endpoint_public_access       = true
  endpoint_public_access_cidrs = var.cluster_endpoint_public_access_cidrs

  # Used as a name prefix: "<cluster>-sg-<suffix>".
  security_group_name = "${var.eks_cluster_name}-sg"

  enable_irsa = true

  access_entries                           = local.merged_access_entries
  enable_cluster_creator_admin_permissions = var.enable_creator_admin

  create_cloudwatch_log_group            = true
  enabled_log_types                      = var.cluster_enabled_log_types
  cloudwatch_log_group_retention_in_days = var.cluster_log_retention_in_days

  addons = local.cluster_addons

  security_group_additional_rules = {
    egress_nodes_ephemeral_ports_tcp = {
      description                = "To node 1025-65535"
      protocol                   = "tcp"
      from_port                  = 1025
      to_port                    = 65535
      type                       = "egress"
      source_node_security_group = true
    }
  }

  # One rule for the whole allow-list, so reordering the list changes no rule address.
  node_security_group_additional_rules = merge(
    {
      ingress_self_all = {
        description = "Node to node all ports/protocols"
        protocol    = "-1"
        from_port   = 0
        to_port     = 0
        type        = "ingress"
        self        = true
      }
    },
    {
      for k, rule in {
        ingress_operator_allow_list = {
          description = "Operator allow-list (project network allowed_cidr_blocks)"
          protocol    = "-1"
          from_port   = 0
          to_port     = 0
          type        = "ingress"
          cidr_blocks = var.allowed_cidr_blocks
        }
      } : k => rule if length(var.allowed_cidr_blocks) > 0
    },
  )

  ip_family                  = "ipv4"
  create_cni_ipv6_iam_policy = false

  vpc_id                   = var.vpc_id
  subnet_ids               = var.subnet_ids
  control_plane_subnet_ids = var.control_plane_subnet_ids

  eks_managed_node_groups = local.managed_node_groups

  kms_key_enable_default_policy = var.kms_key_enable_default_policy
  kms_key_users                 = var.kms_key_users

  # The EKS-owned primary security group is left untagged: the module tags it with separate tag
  # resources whose create can fail on an eventually consistent read, and the two security groups
  # this module creates carry the provider's default tags.
  create_primary_security_group_tags = false

  tags = var.eks_tags
}
