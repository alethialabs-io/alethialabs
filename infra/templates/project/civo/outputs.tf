# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "civo_cluster_name" {
  description = "Cluster name (project-environment). The pipeline configures kubeconfig only when this is non-empty."
  value       = civo_kubernetes_cluster.this.name
}

output "civo_cluster_id" {
  description = "Civo cluster id. The runner reads a fresh kubeconfig for it from the Civo API (GET /v2/kubernetes/clusters/{id})."
  value       = civo_kubernetes_cluster.this.id
}

output "civo_cluster_endpoint" {
  description = "Kubernetes API endpoint URL."
  value       = civo_kubernetes_cluster.this.api_endpoint
}

output "civo_region" {
  description = "Civo region the cluster runs in (the kubeconfig read is region-scoped)."
  value       = var.region
}

output "network_id" {
  description = "The Civo network the cluster is attached to — created here when provision_network is true, otherwise the existing one named by var.network_id."
  value       = local.network_id
}

output "firewall_id" {
  description = "The Civo firewall the cluster's nodes sit behind."
  value       = civo_firewall.this.id
}

output "dns_zone_id" {
  description = "The Civo DNS domain id (created in-template when cloud_dns_enabled, else the existing dns_hosted_zone)."
  value       = length(civo_dns_domain_name.this) > 0 ? civo_dns_domain_name.this[0].id : var.dns_hosted_zone
}

output "bucket_names" {
  description = "Provisioned Object Store bucket names (namespaced by cluster). Empty when no buckets were requested."
  value       = [for b in civo_object_store.bucket : b.name]
}

output "bucket_endpoints" {
  description = "Per-bucket URLs, as Civo reports them."
  value       = { for name, b in civo_object_store.bucket : name => b.bucket_url }
}
