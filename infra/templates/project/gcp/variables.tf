#########################################################################
##                     General Configuration Variables                 ##
#########################################################################

variable "project_id" {
  type        = string
  description = "GCP project ID to deploy resources into"

  # FAIL CLOSED — same shape as aws_account_id in the aws template. This flows from the same
  # CloudAccountID field (packages/core/cloud/gcp_provider.go emits it as `project_id`) and the
  # runner resolves it the same way, so the same empty-value hole exists here. An empty project
  # id fails EVERY google_* resource rather than one, so it must be caught at plan time.
  # Google's rule: 6-30 chars, lowercase letter first, letters/digits/hyphens, no trailing hyphen.
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "project_id must be a valid GCP project id (6-30 chars, lowercase letter first, letters/digits/hyphens, no trailing hyphen). It is empty or malformed — the runner resolves it from the connector's CloudIdentity, or for an ambient-credential runner from $GOOGLE_PROJECT."
  }
}

variable "region" {
  type        = string
  description = "GCP region to deploy to"
}

variable "environment" {
  type        = string
  description = "Environment in which the infrastructure is going to be deployed"
}

variable "project_name" {
  type        = string
  description = "Name of the project / client / product to be used in naming convention"
}

# Per-cloud classification labels emitted by the console (packages/core/cloud/tags.go, B1.2): the
# project's frozen classification dimensions plus the mandatory `alethia_project-id` /
# `alethia_environment-id` sweep handles (GCP label charset — lowercase, `_`-namespaced). Merged
# into local.gcp_default_labels so it lands on every taggable resource; the platform base labels
# always WIN a key collision (they sit on the merge RHS).
variable "classification_tags" {
  type        = map(string)
  description = "Classification + sweep-handle labels to stamp on every taggable resource. Platform base labels override on conflict."
  default     = {}
}

#########################################################################
##                   Networking Variables                              ##
#########################################################################

variable "provision_network" {
  type        = bool
  default     = true
  description = "Whether to provision a new VPC network"
}

# #1987. ADDITIVE, never restrictive: permitted IN ADDITION to the rules the template already
# writes, so the empty default is behaviour-preserving and cannot lock the external runner out of a
# cluster it still has to provision. Read by google_compute_firewall.operator_allow_list.
variable "network_allowed_cidr_blocks" {
  type        = list(string)
  default     = []
  description = "Extra source CIDRs permitted inbound to this network, on top of the template's own rules. Empty (the default) adds nothing."

  validation {
    # alltrue([]) is true, so the empty default passes without a special case.
    condition     = alltrue([for c in var.network_allowed_cidr_blocks : can(cidrhost(c, 0))])
    error_message = "network_allowed_cidr_blocks must all be valid CIDRs (e.g. 10.1.0.0/16)."
  }
}

variable "network_cidr" {
  type        = string
  default     = "10.0.0.0/16"
  description = "Primary CIDR range for the VPC subnet"

  validation {
    condition     = can(cidrhost(var.network_cidr, 0))
    error_message = "network_cidr must be a valid IPv4 CIDR, e.g. 10.0.0.0/16."
  }
}

variable "network_id" {
  type        = string
  default     = ""
  description = "Self-link of an existing VPC network (used when provision_network = false)"
}

variable "subnet_ids" {
  type        = list(string)
  default     = []
  description = "Self-links of user-selected existing subnetworks for a brownfield network (provision_network = false, #1352). Empty = auto-discover the subnetwork in the region derived from var.region. Only the first entry is used (GKE attaches to one subnetwork). Replaces the former write-only subnetwork_id variable."
}

variable "single_cloud_nat" {
  type        = bool
  default     = false
  description = "Whether to use a single Cloud NAT instead of one per zone. Suitable for dev/test environments"
}

variable "pods_cidr_range" {
  type        = string
  default     = "10.1.0.0/16"
  description = "Secondary CIDR range for GKE pods"

  validation {
    condition     = can(cidrhost(var.pods_cidr_range, 0))
    error_message = "pods_cidr_range must be a valid IPv4 CIDR."
  }
}

variable "services_cidr_range" {
  type        = string
  default     = "10.2.0.0/20"
  description = "Secondary CIDR range for GKE services"

  validation {
    condition     = can(cidrhost(var.services_cidr_range, 0))
    error_message = "services_cidr_range must be a valid IPv4 CIDR."
  }
}

#########################################################################
##                   GKE Variables                                     ##
#########################################################################

variable "provision_gke" {
  type        = bool
  default     = true
  description = "Whether to provision a GKE cluster"
}

variable "gke_cluster_version" {
  type = string
  # 1.31 is GONE from GKE — a fresh apply fails with `No valid versions with the prefix "1.31"
  # found` (verified on real GKE: only 1.33/1.34/1.35/1.36 remain). Pin a currently-served minor.
  # NOTE: the managed path sets this from the catalog SSOT (catalog.json); this default is the
  # BYO-IaC fallback only. Keep both on the same standard minor.
  default     = "1.35"
  description = "Desired Kubernetes master version (must be a minor GKE still serves)"
}

variable "gke_maintenance_window" {
  type = object({
    start_time = string
    end_time   = string
    recurrence = string
  })
  # 2026-01-03 is a Saturday. Only the times of day and the length matter after the first date:
  # 01:00-07:00 UTC every Saturday and Sunday, 12 hours a week.
  default = {
    start_time = "2026-01-03T01:00:00Z"
    end_time   = "2026-01-03T07:00:00Z"
    recurrence = "FREQ=WEEKLY;BYDAY=SA,SU"
  }
  description = "When GKE may run automatic maintenance (patch upgrades, node upgrades, repairs that can wait): a recurring window, start and end as RFC 3339 UTC timestamps whose date is the first occurrence, and an RFC 5545 RRULE in UTC. Without one, GKE picks the time. GKE requires each window to last at least 4 hours and at least 48 hours of availability in a rolling 92 days."

  validation {
    condition = (
      can(timecmp(var.gke_maintenance_window.start_time, var.gke_maintenance_window.end_time)) &&
      can(timecmp(timeadd(var.gke_maintenance_window.start_time, "4h"), var.gke_maintenance_window.end_time)) &&
      timecmp(timeadd(var.gke_maintenance_window.start_time, "4h"), var.gke_maintenance_window.end_time) <= 0
    )
    error_message = "gke_maintenance_window: start_time and end_time must be RFC 3339 timestamps, and the window must last at least 4 hours (GKE's minimum)."
  }

  validation {
    condition     = startswith(var.gke_maintenance_window.recurrence, "FREQ=")
    error_message = "gke_maintenance_window.recurrence must be an RFC 5545 RRULE such as FREQ=WEEKLY;BYDAY=SA,SU."
  }
}

variable "gke_block_minor_upgrades" {
  type        = bool
  default     = true
  description = "Whether the cluster carries a \"no minor upgrades\" maintenance exclusion that lasts until its minor's end of support. Every GKE release channel upgrades the control plane on its own; with the exclusion, patch and node upgrades still arrive inside the maintenance window, and a minor upgrade happens only when Alethia changes gke_cluster_version, so the recorded version stays the running one. At end of support GKE upgrades regardless."
}

variable "gke_instance_types" {
  # Equal to the catalog default (packages/core/catalog/catalog.json compute.gcp.default_instance)
  # by rule: TestTemplateNodeDefaultsEqualTheCatalog fails when they differ (#5266).
  type        = list(string)
  default     = ["e2-standard-2"]
  description = "Machine types for the GKE node pool"

  validation {
    condition     = length(var.gke_instance_types) > 0
    error_message = "gke_instance_types must list at least one machine type."
  }
}

variable "gke_node_min_size" {
  type        = number
  default     = 1
  description = "Minimum number of nodes in the node pool"
}

variable "gke_node_max_size" {
  type        = number
  default     = 5
  description = "Maximum number of nodes in the node pool"

  validation {
    condition     = var.gke_node_max_size >= var.gke_node_min_size
    error_message = "gke_node_max_size must be >= gke_node_min_size."
  }
}

variable "gke_node_desired_size" {
  type        = number
  default     = 2
  description = "Initial/desired number of nodes in the node pool"
}

variable "gke_enable_autopilot" {
  type        = bool
  default     = false
  description = "Enable GKE Autopilot mode (ignores node pool configuration when true)"
}

variable "gke_disk_size_gb" {
  type        = number
  default     = 50
  description = "Size of the disk attached to each node (GB)"

  validation {
    condition     = var.gke_disk_size_gb >= 20
    error_message = "gke_disk_size_gb must be at least 20 GB."
  }
}

variable "gke_disk_type" {
  type        = string
  default     = "pd-standard"
  description = "Type of the disk attached to each node (pd-standard, pd-ssd, pd-balanced, hyperdisk-balanced). hyperdisk-balanced is the only type that accepts gke_volume_iops / gke_volume_throughput."

  validation {
    # hyperdisk-balanced added alongside gke_volume_iops/gke_volume_throughput: the google provider
    # states provisioned IOPS and throughput are "Only valid with disk type hyperdisk-balanced", so
    # without this entry the two new knobs would be declared, reachable, and unusable on every legal
    # value of this variable.
    condition     = contains(["pd-standard", "pd-ssd", "pd-balanced", "hyperdisk-balanced"], var.gke_disk_type)
    error_message = "gke_disk_type must be one of pd-standard, pd-ssd, pd-balanced, hyperdisk-balanced."
  }
}

# ── Provisioned boot-disk performance (aws parity: eks_volume_iops) ───────────────────────────
# Both null by default, and null is not merely "the same number as before": modules/gke/main.tf
# renders the `boot_disk` block ONLY when one of them is set, so the default plan is byte-identical
# to the one this template produced before they existed.
variable "gke_volume_iops" {
  type        = number
  default     = null
  description = "Provisioned IOPS for each node's boot disk. Requires gke_disk_type = hyperdisk-balanced. Null (the default) leaves the disk on its type's baseline performance."
}

variable "gke_volume_throughput" {
  type        = number
  default     = null
  description = "Provisioned throughput (MiB/s) for each node's boot disk. Requires gke_disk_type = hyperdisk-balanced. Null (the default) leaves the disk on its type's baseline performance."
}

variable "gke_preemptible" {
  type        = bool
  default     = false
  description = "Whether to use preemptible VMs for the node pool. Preemptible is the LEGACY interruptible tier; prefer gke_spot. Mutually exclusive with gke_spot."
}

# ⚠️ DEFAULT DELIBERATELY FLIPPED true → false in the same commit that wires it.
# This variable shipped `default = true` and was read by NO resource: every GCP node pool this
# template has ever built ran on-demand while the template claimed Spot. Wiring it at `true` would
# have converted every existing node pool to Spot VMs on the next apply — a node-pool replacement
# plus live eviction exposure, delivered by a "parity" change nobody asked for. `false` is what the
# template actually provisions today, so the wiring is a no-op for every project that exists and the
# knob becomes real for anyone who sets it.
variable "gke_spot" {
  type        = bool
  default     = false
  description = "Whether to use Spot VMs for the node pool. Mutually exclusive with gke_preemptible."
}

variable "gke_master_authorized_cidr_blocks" {
  type = list(object({
    cidr_block   = string
    display_name = string
  }))
  default = [{
    cidr_block   = "0.0.0.0/0"
    display_name = "all"
  }]
  description = "CIDR blocks authorized to access the GKE master endpoint"
}

variable "gke_enable_private_nodes" {
  type        = bool
  default     = true
  description = "Whether nodes have only private IP addresses"
}

variable "gke_enable_private_endpoint" {
  type        = bool
  default     = false
  description = "Whether the master endpoint is accessible only from private IP addresses"
}

# `gke_log_retention_days` was DELETED here (#4320, maintainer ruling 2026-09-23). It was declared,
# reachable and read by nothing: GKE has no per-cluster log retention. Honouring it meant either
# retuning the project's `_Default` log bucket — every log in a project this template does not own —
# or a second bucket plus a sink that stores and bills the same logs twice. A stored provider_config
# value is stripped by gcp_provider.go (gcpClusterReserved) rather than emitted undeclared.

#########################################################################
##                   Cloud SQL Variables                               ##
#########################################################################

variable "create_cloud_sql" {
  type        = bool
  default     = false
  description = "Whether to create a Cloud SQL instance"
}

variable "cloud_sql_engine" {
  type        = string
  default     = "POSTGRES"
  description = "Database engine type (POSTGRES or MYSQL)"
}

variable "cloud_sql_engine_version" {
  type = string
  # BARE version only. The cloud-sql module composes "${engine_map[engine]}_${engine_version}",
  # so "POSTGRES_16" here produced the invalid database_version "POSTGRES_POSTGRES_16" and Cloud
  # SQL could never be created. (Matches the Azure template, whose default is likewise "16".)
  default     = "16"
  description = "Database engine version number, e.g. \"16\" for POSTGRES_16 (engine is set separately)"
}

variable "cloud_sql_tier" {
  type        = string
  default     = "db-f1-micro"
  description = "The machine type / tier for the Cloud SQL instance"
}

variable "cloud_sql_disk_size" {
  type        = number
  default     = 10
  description = "Storage size in GB for the Cloud SQL instance"
}

variable "cloud_sql_high_availability" {
  type        = bool
  default     = false
  description = "Whether to enable high availability (regional) for Cloud SQL"
}

variable "cloud_sql_backup_enabled" {
  type        = bool
  default     = true
  description = "Whether automated backups are enabled for Cloud SQL"
}

variable "cloud_sql_backup_retention_days" {
  type        = number
  default     = 7
  description = "Number of days to retain Cloud SQL backups"
}

variable "cloud_sql_deletion_protection" {
  type        = bool
  default     = null
  description = "Whether the Cloud SQL instance refuses deletion. Null (the default) turns it on when environment is production and off otherwise. To tear down a protected instance, set it false and apply first; a destroy is refused while it is on."
}

variable "cloud_sql_final_backup_retention_days" {
  type        = number
  default     = 30
  description = "Days Cloud SQL keeps the final backup it takes when the instance is deleted, from 1 to 365; 0 takes none. The backup costs storage until it expires."

  validation {
    condition     = var.cloud_sql_final_backup_retention_days >= 0 && var.cloud_sql_final_backup_retention_days <= 365 && floor(var.cloud_sql_final_backup_retention_days) == var.cloud_sql_final_backup_retention_days
    error_message = "cloud_sql_final_backup_retention_days must be a whole number of days from 0 to 365."
  }
}

variable "cloud_sql_iam_auth" {
  type        = bool
  default     = false
  description = "Whether to enable IAM authentication for Cloud SQL"
}

variable "cloud_sql_port" {
  type        = number
  default     = 5432
  description = "Port number for the Cloud SQL instance"
}

variable "cloud_sql_database_flags" {
  type = list(object({
    name  = string
    value = string
  }))
  default     = []
  description = "List of database flags to set on the Cloud SQL instance"
}

# Query Insights (#5532) — the GCP analogue of the AWS/Azure "database log exports" row in
# CUSTOMIZABILITY-PARITY.md. Cloud SQL already sends its engine logs to Cloud Logging without any
# setting, and the log flags themselves are `cloud_sql_database_flags` above; what the template could
# not do was turn on per-query latency and plan insight.
#
# `cloud_sql_query_insights_enabled` is deliberately NULLABLE, because `insights_config` is
# Optional+Computed in hashicorp/google (6.50.0 and 8.12.0): a plan with no block keeps whatever the state holds,
# so "absent" cannot mean "off". Unset (null, the default) renders NO `insights_config` block, so an
# instance whose project never sets it plans exactly as it did before and keeps its current setting;
# false renders the block with query_insights_enabled = false, which is what turns it off. The two
# `record_*` switches refine Query Insights and are refused unless it is true (the
# `terraform_data.cloud_sql_query_insights_guard` precondition in cloud-sql.tf), rather than being
# sent to an instance that ignores them.
variable "cloud_sql_query_insights_enabled" {
  type        = bool
  default     = null
  nullable    = true
  description = "Cloud SQL Query Insights (settings.insights_config.query_insights_enabled): per-query latency, load and execution plans in the Cloud SQL console. true turns it on; false turns it off; unset (null, the default) leaves the instance's current setting as it is."
}

variable "cloud_sql_query_insights_record_application_tags" {
  type        = bool
  default     = false
  description = "Record application tags (sqlcommenter) with Query Insights. Requires cloud_sql_query_insights_enabled = true."
}

variable "cloud_sql_query_insights_record_client_address" {
  type        = bool
  default     = false
  description = "Record the client IP address with Query Insights. Requires cloud_sql_query_insights_enabled = true."
}

variable "cloud_sql_authorized_networks" {
  type = list(object({
    name  = string
    value = string
  }))
  default     = []
  description = "List of authorized networks that can connect to Cloud SQL"
}

# Default CHANGED "postgres" -> null by #4320, in the same commit that threaded it into
# modules/cloud-sql. "postgres" was never what the instance got: the module hardcoded
# `<project_name>-user`, so the knob named the admin login and could not change it. Wiring the old
# default would have RENAMED the admin user on every existing instance — which on Cloud SQL means
# replacing it, dropping the login the keyless bootstrap Job (#722) connects as along with its
# grants. `null` resolves to that same derived name inside the module, so nothing deployed moves.
variable "cloud_sql_default_username" {
  type        = string
  default     = null
  description = "Name of the BUILT_IN admin database user. Null (the default) derives \"<project_name>-user\" — the name every existing instance has and the one the credentials secret carries. Setting it on an EXISTING instance replaces the admin user."
}

#########################################################################
##                   Memorystore (Redis) Variables                     ##
#########################################################################

variable "create_memorystore" {
  type        = bool
  default     = false
  description = "Whether to create a Memorystore Redis instance"
}

variable "memorystore_tier" {
  type        = string
  default     = "BASIC"
  description = "Service tier for Memorystore (BASIC or STANDARD_HA)"
}

variable "memorystore_memory_size_gb" {
  type        = number
  default     = 1
  description = "Memory size in GB for the Memorystore instance"
}

variable "memorystore_redis_version" {
  type        = string
  default     = "REDIS_7_0"
  description = "Redis version for Memorystore"
}

# Default CHANGED false -> true by #4320, in the same commit that threaded it into
# modules/memorystore. The two ends disagreed (root false, module true) and nothing threaded the
# root value, so `true` is what every Memorystore instance this template has built is running.
# Wiring the old `false` would have turned Redis AUTH off on every instance whose caller never set
# the knob — a silent security regression dressed as a cleanup. Matching the module keeps every
# deployed instance exactly as it is and makes an explicit `false` mean something for the first time.
variable "memorystore_auth_enabled" {
  type        = bool
  default     = true
  description = "Whether AUTH is enabled for Memorystore. Threaded into modules/memorystore (#4320); the default matches what every instance already runs."
}

variable "memorystore_transit_encryption_mode" {
  type        = string
  default     = "DISABLED"
  description = "Transit encryption mode for Memorystore (DISABLED or SERVER_AUTHENTICATION)"

  validation {
    condition     = contains(["DISABLED", "SERVER_AUTHENTICATION"], var.memorystore_transit_encryption_mode)
    error_message = "memorystore_transit_encryption_mode must be DISABLED or SERVER_AUTHENTICATION."
  }
}

#########################################################################
##                   Pub/Sub Variables                                 ##
#########################################################################

variable "create_pubsub" {
  type        = bool
  default     = false
  description = "Whether to create Pub/Sub topics and subscriptions"
}

variable "pubsub_topics" {
  type = map(object({
    message_retention_duration = optional(string, "86400s")
    subscriptions = list(object({
      name                 = string
      ack_deadline_seconds = optional(number, 10)
      # Ordered delivery. Pub/Sub orders per orderingKey and only on the SUBSCRIPTION side, so a
      # canvas queue carries its switch here rather than on the topic. Changing it FORCES
      # REPLACEMENT of the subscription, dropping its unacknowledged backlog.
      enable_message_ordering = optional(bool, false)
    }))
  }))
  default     = {}
  description = "Map of Pub/Sub topics with their subscriptions"
}

#########################################################################
##                   Firestore Variables                               ##
#########################################################################

variable "create_firestore" {
  type        = bool
  default     = false
  description = "Whether to create a Firestore database"
}

variable "firestore_database_type" {
  type        = string
  default     = "FIRESTORE_NATIVE"
  description = "Firestore database type (FIRESTORE_NATIVE or DATASTORE_MODE)"
}

variable "firestore_location_id" {
  type        = string
  default     = ""
  description = "Location for Firestore database (defaults to the region derived from var.region if empty)"
}

# `firestore_delete_protection_state` used to be declared here, defaulting to
# DELETE_PROTECTION_ENABLED. NOTHING read it — not firestore.tf, not the module, and not
# packages/core/cloud/gcp_provider.go, which emits `firestore_point_in_time_recovery` and nothing
# else for Firestore. modules/firestore/main.tf derives the state from `var.environment` instead.
#
# It is removed rather than wired because a declared-but-unread variable is worse than absent here:
# `provider_config` passthrough (mergeProviderConfig) makes every declared root variable settable
# from the console, so a user could set this one, see it accepted, and get a database whose delete
# protection was decided by something else entirely. Its default also read as the template's
# posture while the real posture — protection in production only, plus deletion_policy = ABANDON so
# a production destroy is never REFUSED, only declined — lives in the module.

variable "firestore_point_in_time_recovery" {
  type        = bool
  default     = false
  description = <<-EOT
    Whether to enable point-in-time recovery on the Firestore database.

    Aggregated with ANY across the project's NoSQL tables, because PITR is a property of the
    DATABASE and GCP allows exactly one Firestore database per project — what the canvas calls a
    "table" is a collection inside that single database. One table asking for point-in-time
    recovery therefore turns it on for all of them.

    When true the database keeps 1-minute snapshots for 7 days; when false, reads reach back one
    hour only. False is also Firestore's own default, so leaving this off leaves an existing
    database exactly as it is. The argument is not force-new: toggling it is an in-place PATCH.
  EOT
}

#########################################################################
##                   Cloud DNS Variables                               ##
#########################################################################

variable "cloud_dns_enabled" {
  type        = bool
  default     = false
  description = "Whether to create Cloud DNS managed zone"
}

variable "cloud_dns_zone_name" {
  type        = string
  default     = ""
  description = "Name of the Cloud DNS managed zone"
}

variable "cloud_dns_domain" {
  type        = string
  default     = ""
  description = "DNS domain name for the managed zone (must end with a dot)"
}


#########################################################################
##                   Cloud Armor Variables                             ##
#########################################################################

variable "cloud_armor_enabled" {
  type        = bool
  default     = false
  description = "Whether to create Cloud Armor security policies"
}

variable "cloud_armor_rules" {
  type = list(object({
    action      = string
    priority    = number
    description = string
    expression  = string
  }))
  default     = []
  description = "List of Cloud Armor security policy rules"
}

variable "cloud_armor_default_action" {
  type        = string
  default     = "allow"
  description = "Action the Cloud Armor catch-all rule applies to every request none of cloud_armor_rules matched. Reachable through the DNS provider_config passthrough."

  # Validated, not free text. The value is now READ (it reaches modules/cloud-armor.default_action —
  # until #1826 it reached nothing at all), and the module binds to the platform ingress, so a typo
  # would either fail mid-apply at the GCP API or, worse, be accepted as a different posture than the
  # operator asked for. Finite and known ⇒ an enumerated set.
  validation {
    condition     = contains(["allow", "deny(403)", "deny(404)", "deny(502)"], var.cloud_armor_default_action)
    error_message = "cloud_armor_default_action must be one of: allow, deny(403), deny(404), deny(502)."
  }
}

#########################################################################
##                   Cloud Storage Variables                           ##
#########################################################################

variable "create_cloud_storage" {
  type        = bool
  default     = false
  description = "Whether to create Cloud Storage buckets"
}

variable "cloud_storage_buckets" {
  type = list(object({
    name_suffix   = string
    location      = optional(string)
    storage_class = optional(string, "STANDARD")
    versioning    = optional(bool, false)
    force_destroy = optional(bool, false)
    # Uniform bucket-level access is NOT a knob, and this attribute is no longer `uniform_access`.
    # UBLA only disables per-object ACLs — it says nothing about public reads — and Cloud Storage
    # REFUSES to turn it back off more than 90 days after it was enabled, so a user-facing switch
    # routed through it would eventually become an apply that can never succeed. UBLA is on for
    # every bucket, permanently; `public_access` drives `public_access_prevention` and the allUsers
    # IAM binding in modules/cloud-storage, which is what actually decides public readability.
    public_access = optional(bool, false)
    lifecycle_rules = optional(list(object({
      action_type          = string
      action_storage_class = optional(string)
      condition_age        = optional(number)
    })), [])
    cors_origins = optional(list(string), [])
    cors_methods = optional(list(string), [])
    # Encrypt this bucket with a customer-managed Cloud KMS key the template creates (#5532). See
    # cloud-storage.tf. Disabling or destroying that key makes the bucket's objects unreadable.
    cmek_enabled = optional(bool, false)
  }))
  default     = []
  description = "List of Cloud Storage buckets to create"

  # `lifecycle_rules` reaches a real `lifecycle_rule` block since #4320. A rule with no age would
  # render an empty `condition`, and SetStorageClass without a class is rejected by the API — both
  # fail here, at plan, naming the knob, instead of at apply against Cloud Storage.
  validation {
    condition = alltrue(flatten([
      for b in var.cloud_storage_buckets : [
        for r in b.lifecycle_rules :
        contains(["Delete", "SetStorageClass", "AbortIncompleteMultipartUpload"], r.action_type) &&
        r.condition_age != null &&
        (r.action_type != "SetStorageClass" || r.action_storage_class != null)
      ]
    ]))
    error_message = "Each cloud_storage_buckets[*].lifecycle_rules entry needs condition_age, an action_type of Delete, SetStorageClass or AbortIncompleteMultipartUpload, and action_storage_class when the action is SetStorageClass."
  }
}

#########################################################################
##                   Artifact Registry Variables                       ##
#########################################################################

variable "provision_artifact_registry" {
  type        = bool
  default     = false
  description = "Whether to provision Artifact Registry repositories"
}

# `format` used to be declared here with a default of "DOCKER" and was DROPPED at the module
# boundary: modules/artifact-registry's own `repos` object type never named it, so tofu's type
# conversion discarded it and main.tf hardcoded format = "DOCKER" regardless. A knob that reads as
# configurable and silently is not is worse than no knob, and the canvas offers no non-Docker
# registry, so it is gone rather than threaded. Whoever adds a second format has to add it to BOTH
# object types and make `docker_config` dynamic — that block is only valid for DOCKER.
#
# `immutable_tags` now defaults TRUE, matching the console column and the other clouds' templates:
# it is the setting a repository built without an opinion should have, and the OFF position has to
# be asked for explicitly rather than arrived at by omission.
#
# `vulnerability_scanning` defaults FALSE, unlike its sibling, and the asymmetry is deliberate
# (#1844). Artifact Registry's per-repository enum is `INHERITED | DISABLED` — there is no
# `ENABLED` — so ON can only mean "follow the project default", which is on only when
# `containerscanning.googleapis.com` is enabled on the tenant's project. Enabling that API is an
# onboarding prerequisite the customer performs (the provisioner is deliberately not a service-usage
# admin), and checks_registry.tf REFUSES the ON position when it is absent rather than landing on
# INHERITED and scanning nothing. A safe-by-default TRUE would therefore fail the plan of every
# project whose tenant has not done that step, on a switch nobody set.
variable "artifact_registry_repos" {
  type = map(object({
    description            = optional(string, "")
    immutable_tags         = optional(bool, true)
    vulnerability_scanning = optional(bool, false)
  }))
  default     = {}
  description = "Map of Artifact Registry repositories to create, keyed by the registry component's name"
}

#########################################################################
##                   Secret Manager Variables                          ##
#########################################################################

variable "custom_secrets" {
  type = list(object({
    name          = string
    generate      = bool
    length        = optional(number, 32)
    special_chars = optional(bool, true)
  }))
  default     = []
  description = "List of secrets to create in Secret Manager"
}

variable "custom_secret_keepers" {
  type        = map(map(string))
  default     = {}
  description = "Map of keepers for the secrets"
}

#########################################################################
##                   Custom Terraform Variables                        ##
#########################################################################

variable "custom_iac_vars" {
  type        = any
  default     = {}
  description = "Object of custom values that can be used for extra terraform files outside of the template"
}

variable "cloud_sql_edition" {
  type        = string
  default     = "ENTERPRISE"
  description = "Cloud SQL edition. ENTERPRISE supports the standard tiers (db-f1-micro etc.); ENTERPRISE_PLUS requires db-perf-optimized-N-* tiers. Left unset, the API now defaults to ENTERPRISE_PLUS and rejects the default tier."
}

# ── external-secrets identity adoption ─────────────────────────────────────────
variable "external_secrets_service_account_email" {
  description = <<-EOT
    OPTIONAL. Email of a PRE-EXISTING Google service account for the external-secrets operator to
    run as, instead of the per-deploy one this template creates.

    Why this exists: a cross-project Secret Manager grant in the TARGET project names this GSA by
    email, and GCP does not treat a same-named recreation as the same identity — destroying the SA
    rewrites the binding to `deleted:serviceAccount:...?uid=<old-uid>`, which the new SA does not
    inherit. GCP IAM also offers no principal-pattern condition, so a grant cannot be written
    against a per-run identity. Adopting a stable GSA lets the target-project grant be applied ONCE.

    Empty (the default) preserves the existing behavior exactly: the template creates and owns the
    GSA. When set, the account must already exist in var.project_id and the caller owns its
    lifecycle — this template will not create, modify or destroy it.
  EOT
  type        = string
  default     = ""

  validation {
    condition     = var.external_secrets_service_account_email == "" || can(regex("^[^@]+@[^@]+\\.iam\\.gserviceaccount\\.com$", var.external_secrets_service_account_email))
    error_message = "external_secrets_service_account_email must be a full service-account email (name@project.iam.gserviceaccount.com), not a bare account id."
  }
}

variable "external_dns_service_account_email" {
  description = <<-EOT
    OPTIONAL. Email of a PRE-EXISTING Google service account external-dns impersonates via Workload
    Identity. REQUIRED for external-dns to function at all on GCP; empty leaves the template
    creating a per-deploy GSA that can write records but cannot LIST zones, which external-dns does
    unconditionally before it writes anything.

    Why adoption rather than a per-deploy account: external-dns's Google provider calls
    managedZones.List(PROJECT) on every reconcile, and `dns.managedZones.list` is a project-level
    permission that `gcloud iam list-testable-permissions` does not offer at managed-zone scope at
    all. So the grant it needs cannot be zone-scoped, and writing a project-level binding needs
    resourcemanager.projects.setIamPolicy — which this template deliberately does not hold (#300),
    and which is self-escalating. The standing GSA and its list-only custom role are created ONCE by
    infra/connector/gcp during onboarding, exactly as service enablement is.

    The account must already exist in var.project_id and the caller owns its lifecycle — this
    template will not create, modify or destroy it. It is granted roles/dns.admin on THIS
    environment's zone (a zone-scoped write the provisioner does hold), so sharing one identity
    across environments in a project shares the ability to list zone NAMES and nothing else.
  EOT
  type        = string
  default     = ""

  validation {
    condition     = var.external_dns_service_account_email == "" || can(regex("^[^@]+@[^@]+\\.iam\\.gserviceaccount\\.com$", var.external_dns_service_account_email))
    error_message = "external_dns_service_account_email must be a full service-account email (name@project.iam.gserviceaccount.com), not a bare account id."
  }
}

# ── keyless Cloud SQL app identity adoption ────────────────────────────────────
variable "cloud_sql_app_service_account_email" {
  description = <<-EOT
    OPTIONAL. Email of a PRE-EXISTING Google service account the app workload impersonates to reach
    Cloud SQL keylessly. REQUIRED for keyless Cloud SQL auth — without it, cloud_sql_iam_auth wires
    nothing and the app keeps using the BUILT_IN password user.

    Why adoption rather than a per-deploy account: `roles/cloudsql.client` and
    `roles/cloudsql.instanceUser` can only be granted at PROJECT scope — a Cloud SQL instance is not
    IAM-policy-bearing, so there is no google_sql_database_instance_iam_member to scope the grant to
    the instance. Writing a project-level binding needs resourcemanager.projects.setIamPolicy, which
    the Alethia provisioner deliberately does NOT hold (#300 removed project-scoped IAM across this
    template). GCP also offers no principal-pattern condition, so the grant cannot be written ahead
    of time against a per-deploy identity whose name depends on region/environment/project_name.

    So the grant is made ONCE, by the customer, in the connector bootstrap module — which runs under
    their own admin rights — and this template adopts the resulting account. Same shape as
    external_secrets_service_account_email.

    Empty (the default) leaves keyless off. When set, the account must already exist in
    var.project_id and the caller owns its lifecycle — this template will not create, modify or
    destroy it.
  EOT
  type        = string
  default     = ""

  validation {
    condition     = var.cloud_sql_app_service_account_email == "" || can(regex("^[^@]+@[^@]+\\.iam\\.gserviceaccount\\.com$", var.cloud_sql_app_service_account_email))
    error_message = "cloud_sql_app_service_account_email must be a full service-account email (name@project.iam.gserviceaccount.com), not a bare account id."
  }
}

variable "create_memorystore_valkey" {
  type        = bool
  description = "Provision Memorystore for Valkey instead of Redis. Mutually exclusive with create_memorystore — the chosen cache engine sets exactly one."
  default     = false
}

variable "memorystore_valkey_engine_version" {
  type        = string
  description = "Valkey engine enum (VALKEY_7_2, …)"
  default     = "VALKEY_7_2"
}

variable "memorystore_valkey_node_type" {
  type        = string
  description = "Per-shard machine size for the Valkey instance"
  default     = "SHARED_CORE_NANO"
}

variable "memorystore_valkey_shard_count" {
  type        = number
  description = "Number of Valkey shards (derived from the requested memory)"
  default     = 1
}

variable "memorystore_valkey_replica_count" {
  type        = number
  description = "Replica nodes per Valkey shard"
  default     = 0
}

# ── Application-layer Secrets encryption (#2004) ────────────────────────────────────────────────
# ON BY DEFAULT, matching what AWS has always done silently (the upstream EKS module defaults
# create_kms_key = true and encrypts `secrets`). Turning it OFF for an existing cluster does not
# decrypt anything already written — GKE keeps reading through the retained key version — so the
# switch is not a way to undo it.
variable "gke_secrets_encryption_enabled" {
  type        = bool
  default     = true
  description = "Envelope-encrypt Kubernetes Secrets in etcd under a customer-managed Cloud KMS key. On by default (AWS parity)."
}

variable "gke_secrets_encryption_rotation_period" {
  type        = string
  default     = "7776000s"
  description = "Cloud KMS rotation period for the Secrets encryption key (default 90 days). Old versions are retained, so existing Secrets stay readable."

  validation {
    # KMS takes seconds-with-suffix and refuses anything under 24h.
    condition     = can(regex("^[0-9]+s$", var.gke_secrets_encryption_rotation_period))
    error_message = "gke_secrets_encryption_rotation_period must be a seconds duration like \"7776000s\"."
  }
}

# ── Node labels, node taints and extra node pools (#5537) ────────────────────────────────────────
# The three blocks below are the cross-cloud node-pool contract, copied VERBATIM from
# packages/core/cloud/testdata/nodepool/reference/variables.tf: type, default, nullable and every
# validation. packages/core/cloud/nodepool_gcp_test.go (assertNodePoolContract) fails if any of
# them drifts, and packages/core/nodekeys/drift_test.go holds their key/value regexes to the one Go
# definition. How GKE builds them is in nodepools.tf; what GKE adds on top (machine types, arm64,
# Autopilot, the template's own node labels) is in checks_nodepools.tf, so these blocks stay
# token-equal to the contract.
#
# Defaults ({}, [], []) render the cluster exactly as before: the default pool's labels are
# unchanged and no google_container_node_pool.extra exists (nodepools.tftest.hcl proves it).
variable "node_labels" {
  type        = map(string)
  default     = {}
  nullable    = false
  description = "Labels on the nodes of every Alethia-managed pool, the default pool included. A pool's own labels win for the same key. At most 24. Keys whose prefix ends in kubernetes.io, k8s.io, karpenter.sh, karpenter.k8s.aws, amazonaws.com, cloud.google.com, gke.io, azure.com, hetzner.cloud or alethia.io are refused."

  validation {
    condition = length(var.node_labels) <= 24 && alltrue([for k, v in var.node_labels :
      length(k) <= 63 && can(regex("^([a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*/)?[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$", k)) &&
      length(v) >= 1 && length(v) <= 63 && can(regex("^([A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?)?$", v))
    ])
    error_message = "node_labels may hold at most 24 labels. A key is [prefix/]name, 1 to 63 characters in all, where the prefix is a lowercase DNS name and the name starts and ends with a letter or digit and holds letters, digits, '-', '_' or '.'. A value is 1 to 63 of the same characters, starting and ending with a letter or digit."
  }

  validation {
    condition = alltrue([for k, v in var.node_labels :
      !strcontains(k, "/") || !can(regex("(kubernetes\\.io|k8s\\.io|karpenter\\.sh|karpenter\\.k8s\\.aws|amazonaws\\.com|cloud\\.google\\.com|gke\\.io|azure\\.com|hetzner\\.cloud|alethia\\.io)$", split("/", k)[0]))
    ])
    error_message = "node_labels keys may not use a prefix ending in kubernetes.io, k8s.io, karpenter.sh, karpenter.k8s.aws, amazonaws.com, cloud.google.com, gke.io, azure.com, hetzner.cloud or alethia.io. Kubernetes, the clouds and Alethia set those labels themselves, and a kubelet refuses to start with them. Use your own prefix, such as example.com/team, or none."
  }
}

variable "node_taints" {
  type = list(object({
    key    = string
    value  = optional(string)
    effect = string
  }))
  default     = []
  nullable    = false
  description = "Taints on the nodes of every extra pool (not the default pool, which runs the platform's add-ons). A pool's own taint wins for the same key and effect. At most 24. effect is one of NoSchedule, PreferNoSchedule and NoExecute."

  validation {
    condition     = length(var.node_taints) <= 24 && alltrue([for t in var.node_taints : contains(["NoSchedule", "PreferNoSchedule", "NoExecute"], t.effect)]) && length(distinct([for t in var.node_taints : "${t.key}:${t.effect}"])) == length(var.node_taints)
    error_message = "node_taints may hold at most 24 taints, each effect must be one of NoSchedule, PreferNoSchedule and NoExecute, and each key/effect pair may appear only once."
  }

  validation {
    condition = alltrue([for t in var.node_taints :
      length(t.key) <= 63 && can(regex("^([a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*/)?[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$", t.key)) &&
      (t.value == null ? true : length(t.value) >= 1 && length(t.value) <= 63 && can(regex("^([A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?)?$", t.value)))
    ])
    error_message = "node_taints key must be [prefix/]name, 1 to 63 characters in all, where the prefix is a lowercase DNS name and the name starts and ends with a letter or digit and holds letters, digits, '-', '_' or '.'. A value, when set, is 1 to 63 of the same characters, starting and ending with a letter or digit."
  }

  validation {
    condition = alltrue([for t in var.node_taints :
      !strcontains(t.key, "/") || !can(regex("(kubernetes\\.io|k8s\\.io|karpenter\\.sh|karpenter\\.k8s\\.aws|amazonaws\\.com|cloud\\.google\\.com|gke\\.io|azure\\.com|hetzner\\.cloud|alethia\\.io)$", split("/", t.key)[0]))
    ])
    error_message = "node_taints keys may not use a prefix ending in kubernetes.io, k8s.io, karpenter.sh, karpenter.k8s.aws, amazonaws.com, cloud.google.com, gke.io, azure.com, hetzner.cloud or alethia.io. Kubernetes, the clouds and Alethia set those taints themselves (alethia.io/arch marks arm64 pools)."
  }
}

variable "extra_node_pools" {
  type = list(object({
    name          = string
    instance_type = string
    min_size      = number
    max_size      = number
    desired_size  = optional(number)
    arch          = optional(string, "amd64")
    capacity_type = optional(string, "on-demand")
    labels        = optional(map(string), {})
    taints = optional(list(object({
      key    = string
      value  = optional(string)
      effect = string
    })), [])
  }))
  default     = []
  nullable    = false
  description = "Node pools beside the default pool. Each has a name, an instance type, min/max/desired sizes, an optional arch (amd64 or arm64) and capacity_type (on-demand or spot), and its own labels and taints. Its nodes carry the label alethia.io/pool=<name>; an arm64 pool also carries the taint alethia.io/arch=arm64:NoSchedule."

  validation {
    condition = length(var.extra_node_pools) <= 10 && length(distinct([for p in var.extra_node_pools : p.name])) == length(var.extra_node_pools) && alltrue([for p in var.extra_node_pools :
      can(regex("^[a-z][a-z0-9]{0,11}$", p.name)) && !contains(["default", "system", "spot"], p.name) && !can(regex("^pool[0-9]+$", p.name))
    ])
    error_message = "extra_node_pools may list at most 10 pools, each with a unique name of 1 to 12 lowercase letters and digits starting with a letter (the AKS pool-name rule, applied on every cloud so the file is portable). The names default, system, spot and pool1, pool2, ... are taken by pools Alethia already makes."
  }

  validation {
    condition = alltrue([for p in var.extra_node_pools :
      can(regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", p.instance_type)) && contains(["amd64", "arm64"], p.arch) && contains(["on-demand", "spot"], p.capacity_type)
    ])
    error_message = "extra_node_pools instance_type must be a cloud instance type such as \"m7g.large\", \"e2-standard-4\", \"Standard_D4s_v5\" or \"cx32\" (letters, digits, '.', '_' and '-', up to 64); arch must be \"amd64\" or \"arm64\"; capacity_type must be \"on-demand\" or \"spot\"."
  }

  validation {
    condition = alltrue([for p in var.extra_node_pools :
      floor(p.min_size) == p.min_size && floor(p.max_size) == p.max_size && p.min_size >= 0 && p.max_size >= 1 && p.max_size <= 100 && p.min_size <= p.max_size &&
      (p.desired_size == null ? true : floor(p.desired_size) == p.desired_size && p.desired_size >= p.min_size && p.desired_size <= p.max_size)
    ])
    error_message = "extra_node_pools sizes must be whole numbers with 0 <= min_size <= desired_size <= max_size and 1 <= max_size <= 100. desired_size may be left out, and then equals min_size."
  }

  validation {
    condition = alltrue([for p in var.extra_node_pools : length(p.labels) <= 25]) && alltrue(flatten([for p in var.extra_node_pools : [for k, v in p.labels :
      length(k) <= 63 && can(regex("^([a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*/)?[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$", k)) &&
      length(v) >= 1 && length(v) <= 63 && can(regex("^([A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?)?$", v))
    ]]))
    error_message = "extra_node_pools labels may hold at most 25 labels per pool. A key is [prefix/]name, 1 to 63 characters in all, where the prefix is a lowercase DNS name and the name starts and ends with a letter or digit and holds letters, digits, '-', '_' or '.'. A value is 1 to 63 of the same characters, starting and ending with a letter or digit."
  }

  validation {
    condition = alltrue(flatten([for p in var.extra_node_pools : [for k, v in p.labels :
      !strcontains(k, "/") || !can(regex("(kubernetes\\.io|k8s\\.io|karpenter\\.sh|karpenter\\.k8s\\.aws|amazonaws\\.com|cloud\\.google\\.com|gke\\.io|azure\\.com|hetzner\\.cloud|alethia\\.io)$", split("/", k)[0]))
    ]]))
    error_message = "extra_node_pools labels keys may not use a prefix ending in kubernetes.io, k8s.io, karpenter.sh, karpenter.k8s.aws, amazonaws.com, cloud.google.com, gke.io, azure.com, hetzner.cloud or alethia.io. Alethia labels every pool alethia.io/pool=<name> itself."
  }

  validation {
    condition = alltrue([for p in var.extra_node_pools :
      length(p.taints) <= 25 && alltrue([for t in p.taints : contains(["NoSchedule", "PreferNoSchedule", "NoExecute"], t.effect)]) && length(distinct([for t in p.taints : "${t.key}:${t.effect}"])) == length(p.taints)
    ])
    error_message = "extra_node_pools taints may hold at most 25 taints per pool, each effect must be one of NoSchedule, PreferNoSchedule and NoExecute, and each key/effect pair may appear only once in a pool."
  }

  validation {
    condition = alltrue(flatten([for p in var.extra_node_pools : [for t in p.taints :
      length(t.key) <= 63 && can(regex("^([a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*/)?[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$", t.key)) &&
      (t.value == null ? true : length(t.value) >= 1 && length(t.value) <= 63 && can(regex("^([A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?)?$", t.value)))
    ]]))
    error_message = "extra_node_pools taints key must be [prefix/]name, 1 to 63 characters in all, where the prefix is a lowercase DNS name and the name starts and ends with a letter or digit and holds letters, digits, '-', '_' or '.'. A value, when set, is 1 to 63 of the same characters, starting and ending with a letter or digit."
  }

  validation {
    condition = alltrue(flatten([for p in var.extra_node_pools : [for t in p.taints :
      !strcontains(t.key, "/") || !can(regex("(kubernetes\\.io|k8s\\.io|karpenter\\.sh|karpenter\\.k8s\\.aws|amazonaws\\.com|cloud\\.google\\.com|gke\\.io|azure\\.com|hetzner\\.cloud|alethia\\.io)$", split("/", t.key)[0]))
    ]]))
    error_message = "extra_node_pools taints keys may not use a prefix ending in kubernetes.io, k8s.io, karpenter.sh, karpenter.k8s.aws, amazonaws.com, cloud.google.com, gke.io, azure.com, hetzner.cloud or alethia.io. Alethia taints every arm64 pool alethia.io/arch=arm64:NoSchedule itself."
  }
}
