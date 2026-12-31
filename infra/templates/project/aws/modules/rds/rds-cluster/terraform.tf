# SPDX-FileCopyrightText: 2017-2023 Cloud Posse, LLC
# SPDX-License-Identifier: Apache-2.0
#
# From cloudposse/terraform-aws-rds-cluster v2.6.0 (03c1ad7f1a8d5c9fa3268913dfcc3fb2a5210391).
# Upstream versions.tf, renamed (README.md in this directory); content unmodified.

terraform {
  required_version = ">= 1.0.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.81.0"
    }
    null = {
      source  = "hashicorp/null"
      version = ">= 2.0"
    }
    random = {
      source  = "hashicorp/random"
      version = ">= 2.0"
    }
  }
}
