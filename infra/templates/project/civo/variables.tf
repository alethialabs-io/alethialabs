# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

variable "project_name" {
  description = "Project name; combined with environment to form the cluster name."
  type        = string
}

variable "environment" {
  description = "Environment name (e.g. dev, staging, prod)."
  type        = string
}

variable "classification_tags" {
  description = "Classification + sweep-handle labels. Stamped on every node as Kubernetes labels (Civo keeps no tags on a cluster). Platform base labels override on conflict."
  type        = map(string)
  default     = {}
}

variable "region" {
  description = "Civo region code (LON1, FRA1, NYC1, MUM1, JKT1)."
  type        = string
  default     = "FRA1"

  validation {
    condition     = can(regex("^[A-Z]{3}[0-9]$", var.region))
    error_message = "region must be a Civo region code such as FRA1 or LON1 (upper case)."
  }
}

variable "kubernetes_version" {
  description = "Civo Kubernetes version label (for example 1.30.5-k3s1, as `civo kubernetes versions` lists it). Empty lets Civo install its current default."
  type        = string
  default     = ""
}

variable "worker_count" {
  description = "Number of nodes in the cluster's default pool. Civo runs the control plane itself, so every node is a worker."
  type        = number
  default     = 2

  validation {
    condition     = var.worker_count >= 1
    error_message = "worker_count must be at least 1."
  }
}

variable "civo_node_size" {
  description = "Civo Kubernetes node size for the default pool (for example g4s.kube.medium: 2 vCPU, 4 GB)."
  type        = string
  default     = "g4s.kube.medium"
}

variable "provision_network" {
  description = "Create a dedicated Civo network for the cluster. When false, the existing network named by network_id is used."
  type        = bool
  default     = true
}

variable "network_id" {
  description = "Existing Civo network id to attach to when provision_network is false."
  type        = string
  default     = ""
}

variable "network_cidr" {
  description = "IPv4 range of the network this template creates (a /22 to /28 outside 10.0.0.0/8). Used only when provision_network is true."
  type        = string
  default     = "192.168.0.0/22"

  validation {
    condition     = can(cidrhost(var.network_cidr, 0))
    error_message = "network_cidr must be a valid IPv4 CIDR (e.g. 192.168.0.0/22)."
  }

  # The Civo API refuses a network wider than /22 or narrower than /28 (invalid_v4_cidr_provided),
  # measured on the floor proof of 2026-12-27.
  validation {
    condition     = !can(cidrhost(var.network_cidr, 0)) || (tonumber(split("/", var.network_cidr)[1]) >= 22 && tonumber(split("/", var.network_cidr)[1]) <= 28)
    error_message = "network_cidr must be a /22 to /28: the Civo API refuses any other size."
  }

  # Civo's managed Cilium allocates pod addresses from 10.0.0.0/8 (cluster-pool) and k3s puts
  # Services on 10.43.0.0/16. A node network inside 10.0.0.0/8 collides with the pod range: the node
  # turns Ready once and then goes NotReady for good. Measured on the floor proof of 2026-12-27 with
  # 10.0.0.0/22 (fails) against 192.168.8.0/22 (stays Ready).
  validation {
    condition     = !can(cidrhost(var.network_cidr, 0)) || !startswith(cidrhost(var.network_cidr, 0), "10.")
    error_message = "network_cidr must be outside 10.0.0.0/8: Civo's Cilium gives pods addresses from that range."
  }
}

variable "network_allowed_cidr_blocks" {
  type        = list(string)
  default     = []
  description = "Extra source CIDRs permitted inbound to the cluster's nodes, on top of the template's own rules. Empty (the default) adds nothing."

  validation {
    condition     = alltrue([for c in var.network_allowed_cidr_blocks : can(cidrhost(c, 0))])
    error_message = "network_allowed_cidr_blocks must all be valid CIDRs (e.g. 10.1.0.0/16)."
  }
}

variable "cloud_dns_enabled" {
  description = "Create the Civo DNS domain for dns_main_domain in-template. Records are published in-cluster by external-dns, never here."
  type        = bool
  default     = false
}

variable "dns_main_domain" {
  description = "Apex domain of the zone (e.g. example.com). Required when cloud_dns_enabled is true."
  type        = string
  default     = ""
}

variable "dns_hosted_zone" {
  description = "Existing Civo DNS domain id, used when cloud_dns_enabled is false. Reported on the dns_zone_id output so the rest of the platform reads one name either way."
  type        = string
  default     = ""
}

variable "buckets" {
  description = <<-EOT
    Civo Object Store buckets. Each becomes one civo_object_store, all sharing one
    civo_object_store_credential created here. Civo sells object storage in 500 GB blocks, so
    `max_size_gb` is a multiple of 500. Versioning, public access and CORS are not attributes
    of civo_object_store, so the cross-cloud fields of those names are not carried.
  EOT
  type = list(object({
    name        = string
    max_size_gb = optional(number, 500)
  }))
  default = []

  validation {
    condition     = alltrue([for b in var.buckets : b.max_size_gb >= 500 && b.max_size_gb % 500 == 0])
    error_message = "buckets[*].max_size_gb must be a multiple of 500 (Civo sells object storage in 500 GB blocks)."
  }
}
