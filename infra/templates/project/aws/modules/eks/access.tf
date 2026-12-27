# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Who administers the cluster: the apply identity (enable_creator_admin, added by the cluster
# module), each IAM user in cluster_admins, and the caller's own access_entries.

data "aws_caller_identity" "current" {}

locals {
  # One entry per cluster admin, keyed by username, then the caller's entries over them.
  merged_access_entries = merge(
    {
      for admin in var.cluster_admins : admin.username => {
        principal_arn = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:user${admin.path}${admin.username}"
        type          = "STANDARD"
        policy_associations = {
          admin = {
            policy_arn = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy"
            access_scope = {
              type = "cluster"
            }
          }
        }
      }
    },
    var.access_entries,
  )
}

# A cluster no identity can administer cannot be repaired from outside, so the plan stops first.
resource "terraform_data" "cluster_access_guard" {
  lifecycle {
    precondition {
      condition     = var.enable_creator_admin || length(var.cluster_admins) > 0 || length(var.access_entries) > 0
      error_message = "This cluster would have no administrator: enable_creator_admin is false and cluster_admins and access_entries are empty. Set at least one."
    }
  }
}
