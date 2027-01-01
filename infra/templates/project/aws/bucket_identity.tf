# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Per-service bucket identity (#10824): a service bound to a bucket gets an IAM role that can reach
# THAT bucket and nothing else. No access key is ever created, and no node, account or provisioner
# credential is ever handed to the workload.
#
# One role per bound SERVICE, not per (service, bucket): a pod runs as one ServiceAccount and IRSA
# maps one ServiceAccount to one role (the `eks.amazonaws.com/role-arn` annotation holds a single
# ARN). A service bound to two buckets therefore gets one role with one statement pair per bucket.
#
# The trust is the IRSA rule AWS documents
# (https://docs.aws.amazon.com/eks/latest/userguide/associate-service-account-role.html): the
# cluster's OIDC provider as the federated principal, and `StringEquals` on BOTH `<issuer>:sub` =
# `system:serviceaccount:<namespace>:<serviceaccount>` and `<issuer>:aud` = `sts.amazonaws.com`.
# Each role names exactly one subject, so a second service in the same project — even in the same
# namespace — is not trusted by it.
#
# The role is a raw `aws_iam_role` with its trust written out here, NOT the upstream
# iam-role-for-service-accounts-eks module irsa.tf uses: under a mocked provider that module's trust
# document is whatever the mock returns, so no plan could show it. Written out, the planned
# `assume_role_policy` IS the trust, and checks_bucket_identity.tftest.hcl asserts it literally.
# That is also why this lives in its own file: checks_irsa_subjects.tftest.hcl pins irsa.tf to the
# module pattern and says a role built another way belongs in another file with its own subject test.
#
# How a pod reaches the role: packages/core/manifests/bucket_identity.go renders the service's own
# ServiceAccount (`<service>-bucket` in the app namespace) annotated with the ARN it reads from the
# `bucket_binding_identities` output below, and sets the bucket name and region as plain env.
#
# Nothing here exists unless a design binds a service to a bucket or gives it a secret environment
# variable: every resource is keyed on var.bucket_bindings or var.secret_env_bindings, which the
# provider writes only when such a service exists, and the output is null otherwise — so an existing
# project plans with no change at all.
#
# ONE IDENTITY PER SERVICE, shared by its buckets and its secret variables (#10684): a pod runs as one
# ServiceAccount, and IRSA maps one ServiceAccount to one role. The role set is therefore the union of
# the two maps' keys. A service in only bucket_bindings keeps exactly the role (name, description,
# trust) it had before secret_env_bindings existed. The secret grant is a SEPARATE inline policy
# (secret_env_identity.tf) that exists only for a service with secret variables, so no existing role
# gains a permission.

locals {
  # The namespace every bound service's pod runs in: the app namespace the provisioner renders into
  # (manifests.BucketIdentityNamespace, which must equal it). A literal here, not a variable, so no
  # tfvar can point a trust at another namespace, and so the BYO reserved-namespace scan
  # (packages/core/argocd/byo_reserved_derived_test.go) can read it.
  bucket_identity_namespace = "default"

  # The cluster's OIDC issuer without its scheme, as IAM spells it in a condition key. Derived from the
  # provider ARN (`arn:aws:iam::<account>:oidc-provider/<issuer>`), the same derivation the upstream
  # IRSA module uses. Empty when there is no cluster; the guard below refuses that shape at plan.
  bucket_identity_oidc_provider_arn = try(module.eks[0].oidc_provider_arn, null) != null ? module.eks[0].oidc_provider_arn : ""
  bucket_identity_oidc_issuer       = local.bucket_identity_oidc_provider_arn == "" ? "" : element(split("oidc-provider/", local.bucket_identity_oidc_provider_arn), 1)

  # The bucket ARNs by bucket_name_suffix (the binding target's name). Empty when no bucket exists.
  bucket_identity_arn_by_key  = try(module.s3_bucket[0].bucket_arn_by_suffix, null) != null ? module.s3_bucket[0].bucket_arn_by_suffix : {}
  bucket_identity_name_by_key = try(module.s3_bucket[0].bucket_name_by_suffix, null) != null ? module.s3_bucket[0].bucket_name_by_suffix : {}

  # The object actions each access level grants. No `s3:*`, no bucket-level write, no policy or ACL
  # action: a service can read, write and delete objects in its bucket and list that bucket, nothing
  # about the bucket itself.
  bucket_identity_object_actions = {
    "read"       = ["s3:GetObject", "s3:GetObjectVersion"]
    "read-write" = ["s3:GetObject", "s3:GetObjectVersion", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"]
  }

  # Every service with an identity, to its ServiceAccount: the bucket-bound services, then the services
  # with secret variables. The guard below refuses a service named in both with two ServiceAccounts.
  service_identity_accounts = merge(
    { for svc, s in var.secret_env_bindings : svc => s.service_account },
    { for svc, b in var.bucket_bindings : svc => b.service_account },
  )

  # Role name: IAM allows 64 characters. The cluster name and the service name are each cut to 24 and
  # a hash of the full pair keeps two long names that share a prefix apart.
  bucket_identity_role_names = {
    for svc, _ in local.service_identity_accounts :
    svc => "${substr(local.eks_name, 0, 24)}-bkt-${substr(svc, 0, 24)}-${substr(sha1("${local.eks_name}/${svc}"), 0, 8)}"
  }

  # Every (service, bucket) pair, for the guard below.
  bucket_identity_pairs = flatten([
    for svc, b in var.bucket_bindings : [for key, access in b.buckets : { service = svc, bucket = key, access = access }]
  ])
  bucket_identity_known_keys = [for b in var.bucket_configuration : b.bucket_name_suffix]
}

# Refuse at PLAN, naming the input, what the API would otherwise accept and then leave useless: a
# role federated to a cluster that does not exist, or a grant on a bucket this project does not build.
# Both operands are plain variables, so this is decided before anything is created.
resource "terraform_data" "bucket_identity_guard" {
  count = length(local.service_identity_accounts) > 0 ? 1 : 0

  lifecycle {
    precondition {
      condition     = var.provision_eks
      error_message = "BUCKET-IDENTITY-001: bucket_bindings and secret_env_bindings need provision_eks = true. A service identity is federated to this environment's own cluster; without one there is nothing for a service to run in and nothing to trust."
    }
    precondition {
      condition     = length(local.bucket_identity_pairs) == 0 || (var.s3_create && alltrue([for p in local.bucket_identity_pairs : contains(local.bucket_identity_known_keys, p.bucket)]))
      error_message = "BUCKET-IDENTITY-002: a bucket_bindings entry names a bucket that is not in bucket_configuration, or s3_create is false. A service can only be bound to a bucket this project builds."
    }
    precondition {
      condition     = alltrue([for svc, s in var.secret_env_bindings : !contains(keys(var.bucket_bindings), svc) || var.bucket_bindings[svc].service_account == s.service_account])
      error_message = "BUCKET-IDENTITY-003: a service is named in bucket_bindings and secret_env_bindings with two different ServiceAccounts. A pod runs as one ServiceAccount, so one service has one identity."
    }
  }
}

resource "aws_iam_role" "bucket_identity" {
  for_each = local.service_identity_accounts

  name = local.bucket_identity_role_names[each.key]
  # A bucket-bound service keeps the description its role always had, so adding secret variables to
  # the template changes nothing on an existing role.
  description = contains(keys(var.bucket_bindings), each.key) ? "Bucket access for service ${each.key} of cluster ${local.eks_name}; trusted only by ${local.bucket_identity_namespace}/${each.value}" : "Secret environment variables for service ${each.key} of cluster ${local.eks_name}; trusted only by ${local.bucket_identity_namespace}/${each.value}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "ServiceAccountOnly"
        Effect    = "Allow"
        Principal = { Federated = local.bucket_identity_oidc_provider_arn }
        Action    = "sts:AssumeRoleWithWebIdentity"
        Condition = {
          StringEquals = {
            "${local.bucket_identity_oidc_issuer}:sub" = "system:serviceaccount:${local.bucket_identity_namespace}:${each.value}"
            "${local.bucket_identity_oidc_issuer}:aud" = "sts.amazonaws.com"
          }
        }
      },
    ]
  })

  depends_on = [terraform_data.bucket_identity_guard]
}

# Inline, so the grant lives and dies with its role and cannot be attached anywhere else.
resource "aws_iam_role_policy" "bucket_identity" {
  for_each = var.bucket_bindings

  name = "bucket-access"
  role = aws_iam_role.bucket_identity[each.key].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = flatten([
      for i, key in sort(keys(each.value.buckets)) : [
        {
          Sid      = "ListBucket${i}"
          Effect   = "Allow"
          Action   = ["s3:ListBucket"]
          Resource = lookup(local.bucket_identity_arn_by_key, key, "")
        },
        {
          Sid      = "Objects${i}"
          Effect   = "Allow"
          Action   = local.bucket_identity_object_actions[each.value.buckets[key]]
          Resource = "${lookup(local.bucket_identity_arn_by_key, key, "")}/*"
        },
      ]
    ])
  })
}

# What the renderer needs, as ONE string: the provisioner keeps only string outputs
# (packages/core/provisioner/manifests_gen.go strOutputs), so a map would be dropped on the floor.
# Null — and so absent from state and from the plan — when no service is bound to a bucket.
# Names and ARNs only; nothing here is a credential.
# A service with secret variables also carries `secrets`: the store names its role may read. A
# bucket-only service's record is exactly what it was before, so an existing output does not change.
output "bucket_binding_identities" {
  description = "JSON: service → {role_arn, region, buckets: {bucket key → bucket name}[, secrets: [name]]} for every service bound to a bucket or with secret variables; null when none is."
  value = length(local.service_identity_accounts) == 0 ? null : jsonencode({
    for svc, _ in local.service_identity_accounts : svc => merge(
      {
        role_arn = aws_iam_role.bucket_identity[svc].arn
        region   = var.region
        buckets  = { for key, _ in try(var.bucket_bindings[svc].buckets, {}) : key => lookup(local.bucket_identity_name_by_key, key, "") }
      },
      # Encoded on both arms so the two results have one type; decoded back into the record.
      jsondecode(contains(keys(var.secret_env_bindings), svc) ? jsonencode({ secrets = sort(var.secret_env_bindings[svc].secrets) }) : "{}"),
    )
  })
}
