# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

terraform {
  required_version = "~> 1.13.0"

  # Console HTTP state proxy — the runner supplies address/lock/unlock at
  # `tofu init -backend-config=...` (per-job token via TF_HTTP_PASSWORD). Do NOT
  # add attributes here.
  backend "http" {}

  required_providers {
    hcloud = {
      source = "hetznercloud/hcloud"
      # Floor 1.56, raised from 1.51 by #1816: `hcloud_zone` (dns.tf) arrived with the Cloud
      # DNS API in 1.54 and went GA in 1.56. A fresh init that resolved 1.51–1.53 would fail on
      # an unknown resource type, so the floor has to move with the resource, not after it.
      version = ">= 1.56, < 2.0"
    }
    talos = {
      source = "siderolabs/talos"
      # Floor 0.11: v0.11.0 is the first release that vendors Talos v1.13 machinery, so it is
      # the minimum that can generate valid v1.13.6 machine config. The lock resolves 0.12.0
      # (#9048), which vendors the Talos 1.14 SDK: every talos_machine_secrets /
      # talos_machine_configuration here passes `talos_version = var.talos_version`, which is what
      # tells the newer SDK to generate config for the v1.13 contract rather than its own. The 0.11
      # line has no newer build. Ceiling < 0.13 keeps the next minor (0.13) a deliberate move.
      # Talos-provider↔Talos coupling: var.talos_version (v1.13.6) has its SSOT in
      # packages/core/compat/matrix.json → components[talos]. The matrix records no provider version
      # (it is not a k8s-windowed component); move this range with talos_version in mind (#1214).
      version = ">= 0.11, < 0.13"
    }
    # Uploads the Talos disk image (raw.xz) into Hetzner and snapshots it.
    # Reads the Hetzner token from the HCLOUD_TOKEN env var, same as hcloud.
    imager = {
      source  = "hcloud-talos/imager"
      version = ">= 1.0, < 2.0"
    }
    # Used only to render Cilium / hcloud-CCM Helm charts to plain manifests
    # (helm_template data source); no tiller/cluster connection needed at plan.
    # v3, like the aws/gcp/azure templates: v3 takes `set` as a LIST attribute
    # (`set = [{ name, value }]`), not repeated blocks (#9048).
    helm = {
      source  = "hashicorp/helm"
      version = ">= 3.0, < 4.0"
    }
    # Hetzner-docs-endorsed provider for Object Storage (S3-compatible) buckets. The
    # provider + resources live in buckets.tf; it is only exercised when var.buckets is
    # non-empty. Reads the S3 endpoint/keys from vars (TF_VAR_hetzner_s3_*), never HCLOUD_TOKEN.
    minio = {
      source  = "aminueza/minio"
      version = "~> 3.3"
    }
  }
}

# Hetzner token is taken from the HCLOUD_TOKEN environment variable (the runner
# injects it). We deliberately do NOT declare a token variable. The raised poll
# interval keeps us under Hetzner's 3600 req/hr API rate limit during apply.
provider "hcloud" {
  poll_interval = "5s"
}

# Also reads HCLOUD_TOKEN from the environment.
provider "imager" {}

# Helm is used only to render charts to manifests (helm_template data source);
# it never connects to a cluster, so an empty config is fine.
provider "helm" {}

locals {
  # "<project>-<environment>": the cluster, its network and firewall, the `cluster` label every hcloud
  # resource carries, and the stem of every server, IP and bucket name.
  #
  # A Hetzner label value is at most 63 characters, so a longer name could never be applied: every
  # labelled resource would be refused. Such a name is cut to 55 characters, trailing separators
  # dropped, and given "-" and the first 7 hex characters of the full name's sha256: at most 63,
  # ending in a letter or digit as a label value must. A name that fits is used as it is, so no
  # existing cluster is renamed.
  cluster_name_full = "${var.project_name}-${var.environment}"
  cluster_name      = length(local.cluster_name_full) <= 63 ? local.cluster_name_full : format("%s-%s", replace(substr(local.cluster_name_full, 0, 55), "/[-._]+$/", ""), substr(sha256(local.cluster_name_full), 0, 7))

  # A server name is a hostname label: at most 63 characters. A name that fits is used as it is. A
  # longer one keeps its suffix ("-cp-1", "-worker-2", "-<pool>-0") and replaces the cluster name in
  # front of it with a cut of it plus "-" and 7 hex characters of its sha256. Only a name that could
  # not be applied before takes the short form.
  #
  # Each server's primary IP is named "<server>-ipv4", so the IP names are unchanged wherever the
  # server name is. Hetzner documents no length limit for a primary IP name, and a server name of
  # 59 to 63 characters that fits keeps an IP name of 64 to 68, exactly as before; this template does
  # not rely on a 63 there. A SHORTENED server name stops at 58 characters all the same, so that its
  # IP name is at most 63: a margin taken only where no name existed before, should such a limit
  # exist.
  server_name_max       = 63
  server_name_short_max = 58
  cluster_name_digest   = substr(sha256(local.cluster_name), 0, 7)

  # Platform base labels stamped on every hcloud resource. `cluster` is the load-bearing base label:
  # the teardown sweep (scripts/e2e/hcloud-cleanup.sh) is scoped to `cluster=<name>`, and the hcloud
  # account is SHARED WITH PROD, so this label must stay authoritative. Classification + sweep-handle
  # labels (var.classification_tags) are merged in UNDER these (base on the merge RHS) so they always
  # WIN a key collision — a renamed classification dimension can never shadow `cluster`.
  base_labels    = { cluster = local.cluster_name }
  default_labels = merge(var.classification_tags, local.base_labels)

  # Kubernetes API + Talos KubePrism ports.
  api_port_k8s        = 6443
  api_port_kube_prism = 7445

  # Architectures we actually need snapshots for (dedup CP + worker arch + every extra pool's arch,
  # so an arm64 pool on an amd64 cluster gets its arm64 Talos image built or reused, #5536).
  architectures = distinct(concat([var.control_plane_arch, var.worker_arch], [for p in var.extra_node_pools : p.arch]))
  need_arm64    = contains(local.architectures, "arm64")
  need_amd64    = contains(local.architectures, "amd64")

  # The Talos snapshot id to boot each role from, chosen by arch.
  cp_image_id     = var.control_plane_arch == "arm64" ? local.image_id_arm64 : local.image_id_amd64
  worker_image_id = var.worker_arch == "arm64" ? local.image_id_arm64 : local.image_id_amd64
}

# Resolve the requested Hetzner location (fails fast on a bad region).
data "hcloud_location" "selected" {
  name = var.region
}

locals {
}
