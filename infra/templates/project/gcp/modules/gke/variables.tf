################################################################################
# General
################################################################################

variable "project_id" {
  type        = string
  description = "GCP project ID"
}

variable "region" {
  type        = string
  description = "GCP region for the GKE cluster"
}

variable "environment" {
  type        = string
  description = "Environment name (e.g. dev, staging, production)"
}

################################################################################
# Cluster
################################################################################

variable "cluster_name" {
  type        = string
  description = "Name of the GKE cluster"
}

variable "node_pool_name" {
  type        = string
  description = "Name of the default node pool. Derived by the caller (local.gke_node_pool_name in checks_naming.tf), which falls back to a truncated-plus-digest form once the readable name would overflow GKE's cap."

  # Defence in depth, not the primary guard — the caller's derivation is. A node-pool name of 40
  # characters or more is rejected by the GKE API with a 400, and #1716 proved that failure lands
  # MID-APPLY, after the cluster and network exist. Refusing it at plan time costs nothing and means
  # a future caller that derives the name wrongly cannot reach the API to find out.
  validation {
    condition     = length(var.node_pool_name) < 40
    error_message = "node_pool_name is ${length(var.node_pool_name)} characters; GKE requires fewer than 40 (Error 400: Node_pool.name must be less than 40 characters)."
  }
}

variable "cluster_version" {
  type        = string
  description = "Kubernetes version for the GKE cluster"
  default     = "1.35"
}

variable "enable_autopilot" {
  type        = bool
  description = "Enable GKE Autopilot mode. When true, no separate node pool is created"
  default     = false
}

################################################################################
# Networking (from VPC module)
################################################################################

variable "network_name" {
  type        = string
  description = "Name of the VPC network"
}

variable "subnet_name" {
  type        = string
  description = "Name of the subnet for the GKE cluster"
}

variable "pod_ip_range_name" {
  type        = string
  description = "Name of the secondary IP range for pods"
}

variable "service_ip_range_name" {
  type        = string
  description = "Name of the secondary IP range for services"
}

################################################################################
# Node pool
################################################################################

variable "machine_types" {
  type        = list(string)
  description = "List of machine types for the default node pool (first element is used)"
  default     = ["e2-standard-4"]
}

variable "node_min_size" {
  type        = number
  description = "Minimum number of nodes in the default node pool"
  default     = 1
}

variable "node_max_size" {
  type        = number
  description = "Maximum number of nodes in the default node pool"
  default     = 5
}

variable "node_desired_size" {
  type        = number
  description = "Initial/desired number of nodes in the default node pool"
  default     = 2
}

variable "disk_size_gb" {
  type        = number
  description = "Disk size in GB for each node"
  default     = 100
}

variable "disk_type" {
  type        = string
  description = "Disk type for each node (pd-standard, pd-ssd, pd-balanced, hyperdisk-balanced)"
  default     = "pd-standard"
}

variable "volume_iops" {
  type        = number
  description = "Provisioned IOPS for each node's boot disk. Only valid with disk_type = hyperdisk-balanced. Null leaves the boot_disk block off entirely."
  default     = null
}

variable "volume_throughput" {
  type        = number
  description = "Provisioned throughput (MiB/s) for each node's boot disk. Only valid with disk_type = hyperdisk-balanced. Null leaves the boot_disk block off entirely."
  default     = null
}

variable "spot" {
  type        = bool
  description = "Run the node pool on Spot VMs."
  default     = false
}

variable "preemptible" {
  type        = bool
  description = "Run the node pool on the legacy preemptible tier. Mutually exclusive with spot."
  default     = false
}

################################################################################
# Access control
################################################################################

variable "enable_private_nodes" {
  type        = bool
  description = "Whether nodes have only private IP addresses. Standard clusters must keep this true (enforced by a precondition in main.tf)."
  default     = true
}

variable "enable_private_endpoint" {
  type        = bool
  description = "Whether the control plane endpoint is reachable only from private IP addresses."
  default     = false
}

variable "master_authorized_cidr_blocks" {
  type = list(object({
    cidr_block   = string
    display_name = string
  }))
  description = "CIDR blocks authorized to access the GKE control plane"
  default = [{
    cidr_block   = "0.0.0.0/0"
    display_name = "All"
  }]
}

################################################################################
# Labels
################################################################################

variable "labels" {
  type        = map(string)
  description = "Labels to apply to all resources"
  default     = {}
}

# #5537. The user's node_labels (the node-pool contract, #5533), already validated at the root and
# already checked not to collide with a key the template sets itself. Empty (the default) renders
# the default pool's labels exactly as before.
variable "node_labels" {
  type        = map(string)
  description = "Kubernetes labels added to the default pool's nodes, beside the template's own. Empty leaves the pool's labels unchanged."
  default     = {}
  nullable    = false
}

# #2004. The Cloud KMS key that envelope-encrypts Kubernetes Secrets in etcd. Empty (the default)
# leaves Secrets under Google's default key, which is what every cluster did before this landed.
variable "secrets_kms_key_id" {
  type        = string
  default     = ""
  description = "Cloud KMS crypto key id for application-layer Secrets encryption. Empty disables it."
}

variable "maintenance_policy" {
  type = object({
    window = object({
      start_time = string
      end_time   = string
      recurrence = string
    })
    minor_exclusion = optional(object({
      name       = string
      start_time = string
      scope      = string
      end        = string
    }))
  })
  description = "The cluster's maintenance policy, built at the root (gke_maintenance.tf): a recurring window, and optionally an exclusion with an until-end-of-support end."
}
