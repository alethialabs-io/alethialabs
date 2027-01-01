# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Binding credentials (#10683, service ledger D5).
#
# A service bound to the cache reads the ElastiCache password user's credentials from an in-cluster
# Secret that an ExternalSecret materializes from Secrets Manager through the aws ClusterSecretStore
# (external-secrets' IRSA role, whose read scope is local.eso_secret_arns). The secret is JSON with
# `username` and `password` (modules/redis), so the connection string is composed in the cluster by
# the ExternalSecret's template. This output is the secret's NAME, never its value.
#
# Only the Redis replication group writes that secret; Valkey serverless does not, so the output is
# null there and a credential facet on a Valkey cache is refused at plan time
# (packages/core/manifests/bindings.go, BindingFacetProblem).

output "redis_credentials_secret_name" {
  description = "Secrets Manager secret NAME (not the value) holding the Redis password user's credentials as JSON {username, password} — the ExternalSecret remoteRef key for a service bound to the cache (#10683)"
  value       = try(module.elasticache[0].redis_secret_name, null) != null ? module.elasticache[0].redis_secret_name : null
}
