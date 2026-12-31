# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

################################################################################
# Accepted for the caller's convenience, read by nothing
################################################################################

variable "aws_region" {
  type        = string
  default     = null
  description = "Not read. The cluster is created in the region of the `aws` provider passed to the module. Kept so a caller that passes it does not break."
}

variable "environment" {
  type        = string
  default     = null
  description = "Not read. Names derive from `eks_cluster_name`. Kept so a caller that passes it does not break."
}

################################################################################
# Cluster
################################################################################

variable "eks_cluster_name" {
  type        = string
  description = "Name of the EKS cluster, for example `eks-ue1-production-demo`. It is the stem of the cluster role, the node roles, the five workload roles and three policy names. At most 33 characters: the eks_workers node group name prefix `<name>-ng-` may carry 37, and the workload role `aws-load-balancer-controller-<name>` IAM's 64."

  validation {
    condition     = can(regex("^[0-9A-Za-z][0-9A-Za-z_-]*$", var.eks_cluster_name))
    error_message = "eks_cluster_name must start with a letter or digit and hold only letters, digits, hyphens and underscores."
  }

  validation {
    condition     = length("aws-load-balancer-controller-${var.eks_cluster_name}") <= 64
    error_message = "eks_cluster_name is longer than 35 characters, so the role aws-load-balancer-controller-<name> would pass IAM's 64-character limit on role names. Use a shorter project or environment name."
  }

  validation {
    condition     = length("${var.eks_cluster_name}-ng-") <= 37
    error_message = "eks_cluster_name is longer than 33 characters, so the eks_workers node group name prefix <name>-ng- would pass the 37 characters EKS allows. Use a shorter project or environment name."
  }
}

variable "eks_cluster_version" {
  type        = string
  default     = "1.35"
  description = "Kubernetes version of the control plane, for example `1.35`."

  validation {
    condition     = can(regex("^[0-9]+[.][0-9]+$", var.eks_cluster_version))
    error_message = "eks_cluster_version must be a Kubernetes minor version such as 1.35."
  }
}

variable "eks_support_type" {
  type        = string
  default     = "STANDARD"
  description = "The cluster's upgrade policy: `STANDARD` or `EXTENDED`. EKS itself defaults to EXTENDED when a cluster is created through its API without one, which bills the extended-support rate once the version leaves standard support. STANDARD is stated here so that charge is a choice; with STANDARD, EKS upgrades the control plane when standard support ends. EKS refuses STANDARD for a cluster whose version is already in extended support: upgrade it to a standard-support version first, or set EXTENDED for it."

  validation {
    condition     = contains(["STANDARD", "EXTENDED"], var.eks_support_type)
    error_message = "eks_support_type must be STANDARD or EXTENDED."
  }
}

variable "allow_long_names" {
  type        = bool
  default     = true
  description = "True gives the cluster role and every node-group role an exact name. False makes those names prefixes with a generated suffix; keep false only for a cluster that was created that way, because switching replaces the roles."

  # A role name prefix takes IAM's 64 characters less the 26 of the generated suffix: 38. The cluster
  # role's prefix is "<cluster>-cluster-" and each node group role's "<group>-eks-node-group-". The
  # AWS provider already refuses a longer prefix at plan; this says which name and why. It refuses
  # nothing the provider accepts, so an existing cluster created with prefixes still plans.
  validation {
    condition = var.allow_long_names || alltrue([
      for prefix in concat(
        ["${var.eks_cluster_name}-cluster-", "${var.eks_cluster_name}-ng-eks-node-group-"],
        [for g in values(var.extra_node_groups) : "${g.name}-eks-node-group-"],
      ) : length(prefix) <= 38
    ])
    error_message = "allow_long_names is false, so the cluster role and the node group roles are named by prefix, and IAM allows a role name prefix of at most 38 characters. With the cluster name ${var.eks_cluster_name} the prefixes are ${jsonencode([for p in concat(["${var.eks_cluster_name}-cluster-", "${var.eks_cluster_name}-ng-eks-node-group-"], [for g in values(var.extra_node_groups) : "${g.name}-eks-node-group-"]) : p if length(p) > 38])}. Keep allow_long_names false only for a cluster created that way; a new cluster takes the default, true."
  }
}

variable "cluster_endpoint_public_access_cidrs" {
  type        = list(string)
  default     = ["0.0.0.0/0"]
  description = "Address ranges that may reach the public API endpoint. The private endpoint is always on."

  validation {
    condition     = length(var.cluster_endpoint_public_access_cidrs) > 0 && alltrue([for c in var.cluster_endpoint_public_access_cidrs : can(cidrhost(c, 0))])
    error_message = "cluster_endpoint_public_access_cidrs must hold at least one CIDR block."
  }
}

variable "cluster_enabled_log_types" {
  type        = list(string)
  default     = ["api", "audit", "authenticator", "controllerManager", "scheduler"]
  description = "Control-plane log types sent to CloudWatch Logs."

  validation {
    condition     = alltrue([for t in var.cluster_enabled_log_types : contains(["api", "audit", "authenticator", "controllerManager", "scheduler"], t)])
    error_message = "cluster_enabled_log_types may hold only api, audit, authenticator, controllerManager and scheduler."
  }
}

variable "cluster_log_retention_in_days" {
  type        = number
  default     = 14
  description = "Days the control-plane log group keeps events."

  validation {
    condition     = contains([0, 1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653], var.cluster_log_retention_in_days)
    error_message = "cluster_log_retention_in_days must be a retention CloudWatch Logs accepts, such as 7, 14, 30 or 365 (0 keeps events forever)."
  }
}

variable "eks_tags" {
  type        = map(string)
  default     = {}
  description = "Tags on everything the cluster module creates, on the EBS CSI add-on, on every EBS volume the driver creates, and on the VPC CNI subnet-discovery policy."
}

variable "kms_key_enable_default_policy" {
  type        = bool
  default     = true
  description = "Keep the account's default statement in the cluster secrets key's policy."
}

variable "kms_key_users" {
  type        = list(string)
  default     = []
  description = "Further IAM principal ARNs allowed to use the cluster secrets key."
}

################################################################################
# Network
################################################################################

variable "vpc_id" {
  type        = string
  description = "ID of the VPC the cluster and node security groups are created in."

  validation {
    condition     = length(var.vpc_id) > 0
    error_message = "vpc_id must not be empty."
  }
}

variable "subnet_ids" {
  type        = list(string)
  description = "Subnets of the cluster's data plane and of every managed node group."

  validation {
    condition     = length(var.subnet_ids) > 0 && alltrue([for s in var.subnet_ids : length(s) > 0])
    error_message = "subnet_ids must hold at least one subnet ID and no empty string."
  }
}

variable "control_plane_subnet_ids" {
  type        = list(string)
  description = "Subnets where the control plane places its network interfaces."

  validation {
    condition     = length(var.control_plane_subnet_ids) > 0 && alltrue([for s in var.control_plane_subnet_ids : length(s) > 0])
    error_message = "control_plane_subnet_ids must hold at least one subnet ID and no empty string."
  }
}

variable "allowed_cidr_blocks" {
  type        = list(string)
  default     = []
  description = "Extra source ranges admitted to the node security group on every protocol and port, as one rule. Empty adds no rule."

  validation {
    condition     = alltrue([for c in var.allowed_cidr_blocks : can(cidrnetmask(c))])
    error_message = "allowed_cidr_blocks must hold IPv4 CIDR blocks."
  }
}

################################################################################
# Cluster access
################################################################################

variable "cluster_admins" {
  type = list(object({
    username = string
    path     = optional(string, "/users/")
  }))
  default     = []
  description = "IAM users of the apply account to make cluster administrators. Each becomes an access entry keyed by `username`, for the user at `<path><username>`."

  validation {
    condition     = length(distinct([for a in var.cluster_admins : a.username])) == length(var.cluster_admins)
    error_message = "cluster_admins names a username more than once; each username is one access entry."
  }
}

variable "access_entries" {
  type        = any
  default     = {}
  description = "Further access entries, keyed, in the shape of the `access_entries` input of terraform-aws-modules/eks 21.30.2. An entry with the same key as a cluster admin replaces it."
}

variable "enable_creator_admin" {
  type        = bool
  default     = true
  description = "Make the identity that runs the apply a cluster administrator."
}

################################################################################
# Default node group (eks_workers)
################################################################################

variable "eks_ami_type" {
  type        = string
  default     = "BOTTLEROCKET_x86_64"
  description = "AMI type of the eks_workers node group, and the shared default of every group."
}

variable "eks_instance_types" {
  type        = list(string)
  default     = ["t3.large"]
  description = "Instance types of the eks_workers node group."

  validation {
    condition     = length(var.eks_instance_types) > 0
    error_message = "eks_instance_types must name at least one instance type."
  }
}

variable "eks_disk_size" {
  type        = number
  default     = 50
  description = "Root volume size of every node, in GiB."

  validation {
    condition     = var.eks_disk_size >= 1
    error_message = "eks_disk_size must be at least 1 GiB."
  }
}

variable "eks_volume_type" {
  type        = string
  default     = "gp3"
  description = "EBS volume type of every node's root volume."

  validation {
    condition     = contains(["standard", "gp2", "gp3", "io1", "io2", "sc1", "st1"], var.eks_volume_type)
    error_message = "eks_volume_type must be an EBS volume type: standard, gp2, gp3, io1, io2, sc1 or st1."
  }
}

variable "eks_volume_iops" {
  type        = number
  default     = 3000
  description = "Provisioned IOPS of every node's root volume."
}

variable "eks_node_additional_policies" {
  type = map(string)
  default = {
    AmazonSSMManagedInstanceCore = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
  }
  description = "Further IAM policies attached to every node role, by key. The key is part of the attachment's state address, so renaming one detaches and re-attaches the policy."
}

variable "eks_ng_min_size" {
  type        = number
  default     = 2
  description = "Minimum node count of eks_workers."

  validation {
    condition     = var.eks_ng_min_size >= 0
    error_message = "eks_ng_min_size must not be negative."
  }
}

variable "eks_ng_max_size" {
  type        = number
  default     = 5
  description = "Maximum node count of eks_workers."

  validation {
    condition     = var.eks_ng_max_size >= 1 && var.eks_ng_max_size >= var.eks_ng_min_size
    error_message = "eks_ng_max_size must be at least 1 and at least eks_ng_min_size."
  }
}

variable "eks_ng_desired_size" {
  type        = number
  default     = 2
  description = "Node count eks_workers starts with."

  validation {
    condition     = var.eks_ng_desired_size >= var.eks_ng_min_size && var.eks_ng_desired_size <= var.eks_ng_max_size
    error_message = "eks_ng_desired_size must lie between eks_ng_min_size and eks_ng_max_size."
  }
}

variable "eks_ng_capacity_type" {
  type        = string
  default     = "ON_DEMAND"
  description = "Capacity type of eks_workers: ON_DEMAND or SPOT."

  validation {
    condition     = contains(["ON_DEMAND", "SPOT"], var.eks_ng_capacity_type)
    error_message = "eks_ng_capacity_type must be ON_DEMAND or SPOT."
  }
}

variable "node_labels" {
  type        = map(string)
  default     = {}
  nullable    = false
  description = "Kubernetes labels of the eks_workers nodes. Empty sets none."
}

################################################################################
# Extra node groups
################################################################################

variable "extra_node_groups" {
  type = map(object({
    name           = string
    instance_types = list(string)
    ami_type       = string
    capacity_type  = string
    min_size       = number
    max_size       = number
    desired_size   = number
    labels         = map(string)
    taints = map(object({
      key    = string
      value  = optional(string)
      effect = string
    }))
  }))
  default     = {}
  nullable    = false
  description = "Further managed node groups, by key, fully resolved by the caller. `name` is the group's name prefix and its launch template's, at most 36 characters. Each group gets the shared settings and isolation of eks_workers."

  validation {
    condition     = alltrue([for k, g in var.extra_node_groups : length(g.name) >= 3 && length(g.name) <= 36])
    error_message = "Each extra node group name must be 3 to 36 characters: EKS appends a suffix to it, and EC2 needs a launch template name of at least 3."
  }

  validation {
    condition     = alltrue([for k, g in var.extra_node_groups : contains(["ON_DEMAND", "SPOT"], g.capacity_type)])
    error_message = "Each extra node group's capacity_type must be ON_DEMAND or SPOT."
  }

  validation {
    condition = alltrue([for k, g in var.extra_node_groups :
      g.min_size >= 0 && g.max_size >= 1 && g.min_size <= g.desired_size && g.desired_size <= g.max_size
    ])
    error_message = "Each extra node group needs 0 <= min_size <= desired_size <= max_size and max_size >= 1."
  }

  validation {
    condition = alltrue(flatten([for k, g in var.extra_node_groups : [
      for t in values(g.taints) : contains(["NO_SCHEDULE", "NO_EXECUTE", "PREFER_NO_SCHEDULE"], t.effect)
    ]]))
    error_message = "Taint effects must be spelled the EKS way: NO_SCHEDULE, NO_EXECUTE or PREFER_NO_SCHEDULE."
  }
}

################################################################################
# Workload identity
################################################################################

variable "external_dns_zone_id" {
  type        = string
  default     = ""
  description = "ID of the one Route 53 hosted zone whose records the DNS role may change. Empty or null names a placeholder zone, so the role can change no records."
}

variable "secret_resource_arns" {
  type        = list(string)
  description = "Secrets Manager secret ARNs, or ARN patterns ending in `*`, that the external-secrets role may read."

  validation {
    condition     = length(var.secret_resource_arns) > 0
    error_message = "secret_resource_arns must name at least one secret or secret pattern; a statement with no resource is refused by IAM."
  }
}

variable "secrets_kms_key_arns" {
  type        = list(string)
  default     = []
  description = "KMS key ARNs the external-secrets role may decrypt with. Empty gives the role no kms:Decrypt statement."

  validation {
    condition     = !contains(var.secrets_kms_key_arns, "*")
    error_message = "secrets_kms_key_arns must name keys by ARN; a wildcard is refused. Pass an empty list when there is no key."
  }
}
