# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Engine, providers and backend. The runner supplies the backend address at init.
terraform {
  required_version = "~> 1.13.0"

  backend "http" {}

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.0, < 7.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.0"
    }
  }
}

locals {
  # Tags every AWS resource gets from the provider. The classification tags come first so the three
  # platform keys win a clash. Both AWS providers read this one map.
  provider_default_tags = merge(var.classification_tags, {
    Environment = title(var.environment)
    Service     = var.project_name
    ManagedBy   = "opentofu"
  })

  # The cluster's API endpoint and CA for the kubernetes and helm providers. module.eks has no
  # instance when provision_eks is false, so both are read through the null probe and fall back to
  # "" (the kubernetes provider refuses null).
  eks_provider_host    = try(module.eks[0].eks_cluster_endpoint, null) != null ? module.eks[0].eks_cluster_endpoint : ""
  eks_provider_ca_data = try(module.eks[0].eks_cluster_certificate_authority_data, null) != null ? module.eks[0].eks_cluster_certificate_authority_data : ""
}

provider "aws" {
  region = var.region

  default_tags {
    tags = local.provider_default_tags
  }
}

# CloudFront-scope WAF web ACLs can only be created in us-east-1; module.wafv2_cloudfront uses this.
provider "aws" {
  alias  = "virginia"
  region = "us-east-1"

  default_tags {
    tags = local.provider_default_tags
  }
}

# Nothing in the template declares a kubernetes_* or helm_* resource, so these two providers are
# never evaluated today; they are here so one added later has a configured provider. There is no
# exec block: the runner image has no AWS CLI.
provider "kubernetes" {
  host                   = local.eks_provider_host
  cluster_ca_certificate = base64decode(local.eks_provider_ca_data)
}

provider "helm" {
  kubernetes = {
    host                   = local.eks_provider_host
    cluster_ca_certificate = base64decode(local.eks_provider_ca_data)
  }
}
