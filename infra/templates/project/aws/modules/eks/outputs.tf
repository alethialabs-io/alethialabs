# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

################################################################################
# Cluster
################################################################################

output "eks_cluster_id" {
  description = "Name of the cluster."
  value       = module.eks.cluster_name
}

output "eks_cluster_arn" {
  description = "ARN of the cluster."
  value       = module.eks.cluster_arn
}

output "eks_cluster_endpoint" {
  description = "Endpoint of the cluster's Kubernetes API."
  value       = module.eks.cluster_endpoint
}

output "eks_cluster_certificate_authority_data" {
  description = "Base64-encoded certificate authority data of the cluster's API."
  value       = module.eks.cluster_certificate_authority_data
}

output "eks_cluster_version" {
  description = "Kubernetes version of the cluster."
  value       = module.eks.cluster_version
}

output "oidc_provider_arn" {
  description = "ARN of the cluster's IAM OIDC provider, which workload roles federate to."
  value       = module.eks.oidc_provider_arn
}

output "node_security_group_id" {
  description = "ID of the security group every managed node group shares."
  value       = module.eks.node_security_group_id
}

output "cluster_access_entries" {
  description = "Access entries the module adds besides the apply identity's, by key: one per cluster admin, with the caller's access_entries merged over them."
  value       = local.merged_access_entries
}

################################################################################
# Node groups
################################################################################

output "node_iam_role_name" {
  description = "Name of the eks_workers node role."
  value       = module.eks.eks_managed_node_groups["eks_workers"].iam_role_name
}

output "node_iam_role_arn" {
  description = "ARN of the eks_workers node role."
  value       = module.eks.eks_managed_node_groups["eks_workers"].iam_role_arn
}

output "managed_node_group_defaults" {
  description = "The settings every managed node group shares."
  value       = local.node_group_defaults
}

output "managed_node_groups" {
  description = "By group key, the input each managed node group is built from."
  value       = local.managed_node_groups
}

output "managed_node_group_render" {
  description = "By group key, the labels and taints of the planned node group."
  value = {
    for key, group in module.eks.eks_managed_node_groups : key => {
      labels = group.node_group_labels
      taints = group.node_group_taints
    }
  }
}

################################################################################
# Workload roles
################################################################################

output "eks_irsa_external_dns_arn" {
  description = "ARN of the role shared by external-dns, the external-dns add-on and cert-manager."
  value       = module.iam_assumable_role_external_dns.iam_role_arn
}

output "eks_irsa_external_secrets_arn" {
  description = "ARN of the External Secrets Operator role. Its path is /, so the role name is the ARN's last segment."
  value       = module.iam_assumable_role_admin_secrets_operator.iam_role_arn
}

output "eks_irsa_alb_controller_arn" {
  description = "ARN of the AWS Load Balancer Controller role."
  value       = module.iam_assumable_role_admin_aws_load_balancer_controller.iam_role_arn
}
