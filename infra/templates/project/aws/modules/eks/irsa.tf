# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Workload identity: one IAM role per platform controller, assumable through the cluster's OIDC
# provider by exactly the Kubernetes ServiceAccounts listed in its block. The module matches the
# token's subject and audience with StringEquals. Each list is written literally here, so tests can
# read the trusted ServiceAccounts from this file. Role names are exact and independent of
# allow_long_names. The policies the roles carry are in irsa_policies.tf.

# VPC CNI (the vpc-cni add-on). The module writes the IPv4 CNI policy; subnet discovery is added.
module "vpc_cni_irsa" {
  source  = "terraform-aws-modules/iam/aws//modules/iam-role-for-service-accounts-eks"
  version = "5.34.0"

  role_name = "AmazonEKS-VPC-CNI-${var.eks_cluster_name}"

  attach_vpc_cni_policy = true
  vpc_cni_enable_ipv4   = true

  role_policy_arns = {
    subnet_discovery = aws_iam_policy.vpc_cni_subnet_discovery.arn
  }

  oidc_providers = {
    main = {
      provider_arn               = module.eks.oidc_provider_arn
      namespace_service_accounts = ["kube-system:aws-node"]
    }
  }
}

# EBS CSI driver (the aws-ebs-csi-driver add-on).
module "irsa-ebs-csi" {
  source  = "terraform-aws-modules/iam/aws//modules/iam-role-for-service-accounts-eks"
  version = "5.34.0"

  role_name = "AmazonEKS-EBS-CSI-${var.eks_cluster_name}"

  role_policy_arns = {
    ebs_csi_policy = "arn:aws:iam::aws:policy/service-role/AmazonEBSCSIDriverPolicy"
  }

  oidc_providers = {
    main = {
      provider_arn               = module.eks.oidc_provider_arn
      namespace_service_accounts = ["kube-system:ebs-csi-controller-sa"]
    }
  }
}

# External Secrets Operator. Its ARN is an output; the root derives the role name from the ARN's last
# segment, so the role keeps the default path "/".
module "iam_assumable_role_admin_secrets_operator" {
  source  = "terraform-aws-modules/iam/aws//modules/iam-role-for-service-accounts-eks"
  version = "5.34.0"

  role_name = "${var.eks_cluster_name}-secrets-operator"

  role_policy_arns = {
    eso_policy = aws_iam_policy.secrets_operator.arn
  }

  oidc_providers = {
    main = {
      provider_arn               = module.eks.oidc_provider_arn
      namespace_service_accounts = ["external-secrets-operator:external-secrets-operator-sa"]
    }
  }
}

# DNS: the platform external-dns, the marketplace external-dns add-on and cert-manager's DNS01
# solver share this role, because all three write records in the same zone.
module "iam_assumable_role_external_dns" {
  source  = "terraform-aws-modules/iam/aws//modules/iam-role-for-service-accounts-eks"
  version = "5.34.0"

  role_name = "${var.eks_cluster_name}-external-dns"

  role_policy_arns = {
    external_dns_policy = aws_iam_policy.external_dns.arn
  }

  oidc_providers = {
    main = {
      provider_arn               = module.eks.oidc_provider_arn
      namespace_service_accounts = ["external-dns:external-dns-sa", "external-dns:addon-external-dns", "cert-manager:cert-manager"]
    }
  }
}

# AWS Load Balancer Controller (installed by the ArgoCD Application aws-load-balancer-controller).
module "iam_assumable_role_admin_aws_load_balancer_controller" {
  source  = "terraform-aws-modules/iam/aws//modules/iam-role-for-service-accounts-eks"
  version = "5.34.0"

  role_name = "aws-load-balancer-controller-${var.eks_cluster_name}"

  role_policy_arns = {
    alb_controller_policy = aws_iam_policy.aws_load_balancer_controller.arn
  }

  oidc_providers = {
    main = {
      provider_arn               = module.eks.oidc_provider_arn
      namespace_service_accounts = ["kube-system:aws-load-balancer-controller-sa"]
    }
  }
}
