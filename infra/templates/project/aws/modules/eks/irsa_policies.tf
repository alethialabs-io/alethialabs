# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# The IAM policies this module writes for the workload roles in irsa.tf.
#
# All four are created by name prefix. IAM cannot update a policy's description, so each description
# below is part of the deployed policy: changing its text replaces the policy.

locals {
  # The Load Balancer Controller version the ArgoCD Application installs (chart 1.7.1 in
  # infra/templates/argocd/aws-load-balancer-controller.yaml). Its IAM policy is checked in as
  # published for that version; bump both together.
  aws_load_balancer_controller_version = "v2.7.1"

  # With no zone, the record statement names a zone that cannot exist, never "*".
  external_dns_zone_arn = "arn:aws:route53:::hostedzone/${var.external_dns_zone_id == null || var.external_dns_zone_id == "" ? "00000000" : var.external_dns_zone_id}"
}

################################################################################
# VPC CNI subnet discovery
################################################################################

# The CNI's subnet discovery needs ec2:DescribeSubnets, which the CNI policy the role module writes
# does not grant. Without it a node cannot add a second network interface, which caps its pods at
# the first interface's addresses. DescribeSubnets cannot be scoped to a resource.
data "aws_iam_policy_document" "vpc_cni_subnet_discovery" {
  statement {
    sid       = "VpcCniSubnetDiscovery"
    effect    = "Allow"
    actions   = ["ec2:DescribeSubnets"]
    resources = ["*"]
  }
}

resource "aws_iam_policy" "vpc_cni_subnet_discovery" {
  name_prefix = "AmazonEKS-VPC-CNI-SubnetDiscovery"
  description = "ec2:DescribeSubnets for the VPC CNI's subnet discovery on ${var.eks_cluster_name} — absent from the pinned iam module's generated policy."
  policy      = data.aws_iam_policy_document.vpc_cni_subnet_discovery.json

  tags = var.eks_tags
}

################################################################################
# DNS (external-dns, the external-dns add-on, cert-manager)
################################################################################

# Records may change in the one project zone. Listing zones is account-wide because external-dns
# resolves names to zones by listing them.
resource "aws_iam_policy" "external_dns" {
  name_prefix = "${var.eks_cluster_name}-external-dns-"
  description = "Route53 access for the project's external-dns hosted zone"

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["route53:ChangeResourceRecordSets", "route53:ListResourceRecordSets"]
        Resource = local.external_dns_zone_arn
      },
      {
        Effect   = "Allow"
        Action   = ["route53:GetChange", "route53:ListHostedZones", "route53:ListHostedZonesByName", "route53:ListTagsForResource"]
        Resource = "*"
      },
    ]
  })
}

################################################################################
# External Secrets Operator
################################################################################

resource "aws_iam_policy" "secrets_operator" {
  name_prefix = "${var.eks_cluster_name}-secrets-operator-policy"
  description = "EKS external-secrets-operator  policy for cluster ${var.eks_cluster_name}"

  policy = jsonencode({
    Version = "2012-10-17"
    # The decrypt statement is there only when there is a key to name: a statement with no resource
    # is refused by IAM.
    Statement = concat(
      [
        {
          Sid      = "ReadProjectSecrets"
          Effect   = "Allow"
          Action   = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
          Resource = var.secret_resource_arns
        },
      ],
      length(var.secrets_kms_key_arns) > 0 ? [
        {
          Sid      = "KMSDecrypt"
          Effect   = "Allow"
          Action   = "kms:Decrypt"
          Resource = var.secrets_kms_key_arns
        },
      ] : [],
    )
  })
}

################################################################################
# AWS Load Balancer Controller
################################################################################

resource "aws_iam_policy" "aws_load_balancer_controller" {
  name_prefix = "aws-load-balancer-controller"
  description = "EKS aws-load-balancer-controller policy for cluster ${var.eks_cluster_name}"
  policy      = file("${path.module}/policies/aws-load-balancer-controller-${local.aws_load_balancer_controller_version}.json")
}
