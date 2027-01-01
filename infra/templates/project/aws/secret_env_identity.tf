# SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Secret environment variables (#10684): the read grant of a service's OWN identity on its OWN secrets.
#
# The value of a secret variable is written by the console, keyless, straight into Secrets Manager
# under a name the database computes (`alethia/<environment id>/<md5(service name)>/<VARIABLE>`,
# apps/console/lib/db/schema/service-secret-env.ts). It never passes through tofu, its state or a plan.
# What this file adds is the read side: the service's role (bucket_identity.tf, one per service) may
# GetSecretValue on exactly the names listed for it in var.secret_env_bindings, and on nothing else.
# External Secrets then reads them through a namespaced SecretStore that authenticates as the service's
# own ServiceAccount (packages/core/manifests/secret_env.go), never through the shared ClusterSecretStore.
#
# Each resource is an exact secret name plus `-??????`, the six random characters Secrets Manager appends
# to every ARN (https://docs.aws.amazon.com/secretsmanager/latest/userguide/auth-and-access_iam-policies.html#auth-and-access_iam-policies_wildcard).
# There is no prefix wildcard, so a service cannot read a secret added to another service later, even
# under its own prefix, until the design lists it.
#
# Conditional by construction: the policy exists only for a service in var.secret_env_bindings, which
# the provider writes only when a service has a secret variable with a value set. An existing project,
# and an existing bucket-bound service, gain nothing.

resource "aws_iam_role_policy" "secret_env" {
  for_each = var.secret_env_bindings

  name = "secret-env-read"
  role = aws_iam_role.bucket_identity[each.key].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ReadOwnSecrets"
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
        Resource = [for name in sort(each.value.secrets) : "arn:aws:secretsmanager:${var.region}:${var.aws_account_id}:secret:${name}-??????"]
      },
    ]
  })
}
