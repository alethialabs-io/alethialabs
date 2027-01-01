# SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The highly available control plane (#10725, api_lb.tf): what a three-node control plane builds, what a
# single node keeps, and THE EXISTING-CLUSTER RULE — a running cluster keeps the control-plane size it
# was built with, and a cluster built before this change plans exactly what it planned before. The
# mocks are nodepool_hetzner.tftest.hcl's (see its header).

mock_provider "hcloud" {
  mock_resource "hcloud_load_balancer" {
    defaults = { id = "4144", ipv4 = "203.0.113.10" }
  }
  mock_resource "hcloud_placement_group" {
    defaults = { id = "4145" }
  }
  # Numeric ids: a load balancer target takes the server's id as a number.
  mock_resource "hcloud_server" {
    defaults = { id = "4146" }
  }
  mock_resource "hcloud_network" {
    defaults = { id = "4141" }
  }
  mock_resource "hcloud_firewall" {
    defaults = { id = "4142" }
  }
  mock_resource "hcloud_primary_ip" {
    defaults = { id = "4143" }
  }
  # The extra pools' subnet ledger (#5595) reads as on a FRESH cluster: no firewall, no pool servers.
  # Runs that need a recorded ledger override these per run. Pinned rather than left to the mock, so
  # a generated value can never be read as a record.
  mock_data "hcloud_firewalls" {
    defaults = { firewalls = [] }
  }
  mock_data "hcloud_servers" {
    defaults = { servers = [] }
  }
}

mock_provider "talos" {}
mock_provider "imager" {}

# Each architecture's Talos snapshot gets its OWN id, so a pool that boots the wrong architecture's
# image is told apart from one that boots the right one. (Left to mock_provider, both ids are the
# same generated value, and the per-arch image assertion below could not fail.) This file runs with
# `talos_image_cache = "disabled"`, whose build is the per-cluster `imager_image.<arch>_cluster`.
override_resource {
  target = imager_image.arm64_cluster
  values = { image_id = "talos-arm64-snapshot" }
}

override_resource {
  target = imager_image.amd64_cluster
  values = { image_id = "talos-amd64-snapshot" }
}

# imager_image validates that its image_url is https, which a generated mock string is not. Only the
# subnet runs below APPLY, and they need it.
override_data {
  target = data.talos_image_factory_urls.amd64
  values = {
    urls = {
      disk_image            = "https://factory.talos.dev/image/mock/amd64/disk_image"
      disk_image_secureboot = "https://factory.talos.dev/image/mock/amd64/disk_image_secureboot"
      initramfs             = "https://factory.talos.dev/image/mock/amd64/initramfs"
      installer             = "https://factory.talos.dev/image/mock/amd64/installer"
      installer_secureboot  = "https://factory.talos.dev/image/mock/amd64/installer_secureboot"
      iso                   = "https://factory.talos.dev/image/mock/amd64/iso"
      iso_secureboot        = "https://factory.talos.dev/image/mock/amd64/iso_secureboot"
      kernel                = "https://factory.talos.dev/image/mock/amd64/kernel"
      kernel_command_line   = "https://factory.talos.dev/image/mock/amd64/kernel_command_line"
      pxe                   = "https://factory.talos.dev/image/mock/amd64/pxe"
      uki                   = "https://factory.talos.dev/image/mock/amd64/uki"
    }
  }
}

override_data {
  target = data.talos_image_factory_urls.arm64
  values = {
    urls = {
      disk_image            = "https://factory.talos.dev/image/mock/arm64/disk_image"
      disk_image_secureboot = "https://factory.talos.dev/image/mock/arm64/disk_image_secureboot"
      initramfs             = "https://factory.talos.dev/image/mock/arm64/initramfs"
      installer             = "https://factory.talos.dev/image/mock/arm64/installer"
      installer_secureboot  = "https://factory.talos.dev/image/mock/arm64/installer_secureboot"
      iso                   = "https://factory.talos.dev/image/mock/arm64/iso"
      iso_secureboot        = "https://factory.talos.dev/image/mock/arm64/iso_secureboot"
      kernel                = "https://factory.talos.dev/image/mock/arm64/kernel"
      kernel_command_line   = "https://factory.talos.dev/image/mock/arm64/kernel_command_line"
      pxe                   = "https://factory.talos.dev/image/mock/arm64/pxe"
      uki                   = "https://factory.talos.dev/image/mock/arm64/uki"
    }
  }
}
mock_provider "minio" {}

variables {
  project_name      = "acme"
  environment       = "prod"
  region            = "fsn1"
  talos_image_cache = "disabled"
}

# ── A production environment at the default: three nodes, a spread group, the API load balancer. ──
run "three_nodes_build_an_api_load_balancer" {
  command = apply

  variables {
    control_plane_count = 3
  }

  assert {
    condition     = local.control_plane_count == 3 && length(hcloud_server.control_planes) == 3 && length(hcloud_primary_ip.control_plane_ipv4) == 3
    error_message = "control_plane_count = 3 on a new cluster must build three control-plane servers and three primary IPs."
  }

  assert {
    condition     = length(hcloud_placement_group.control_plane) == 1 && hcloud_placement_group.control_plane[0].type == "spread"
    error_message = "A three-node control plane must get one spread placement group."
  }

  assert {
    condition     = alltrue([for s in hcloud_server.control_planes : tostring(s.placement_group_id) == hcloud_placement_group.control_plane[0].id])
    error_message = "Every control-plane server must be in the spread placement group."
  }

  assert {
    condition     = alltrue([for s in hcloud_server.workers : s.placement_group_id == null])
    error_message = "Workers must not be placed in the control plane's placement group."
  }

  assert {
    condition = (
      length(hcloud_load_balancer.api) == 1 && hcloud_load_balancer.api[0].load_balancer_type == "lb11" &&
      length(hcloud_load_balancer_network.api) == 1 && hcloud_load_balancer_network.api[0].ip == "10.0.0.100"
    )
    error_message = "A three-node control plane must get one lb11 load balancer attached to the private network at 10.0.0.100."
  }

  assert {
    condition = (
      hcloud_load_balancer_service.api[0].protocol == "tcp" && hcloud_load_balancer_service.api[0].listen_port == 6443 &&
      hcloud_load_balancer_service.api[0].destination_port == 6443 &&
      hcloud_load_balancer_service.api[0].health_check[0].protocol == "tcp" && hcloud_load_balancer_service.api[0].health_check[0].port == 6443
    )
    error_message = "The API service must be TCP 6443 -> 6443 with a TCP health check on 6443."
  }

  assert {
    condition     = length(hcloud_load_balancer_target.api) == 3 && alltrue([for t in hcloud_load_balancer_target.api : t.use_private_ip && t.type == "server"])
    error_message = "Each control-plane server must be a target, reached over its private address."
  }

  assert {
    condition     = local.cluster_endpoint == "https://203.0.113.10:6443"
    error_message = "The cluster endpoint must be the load balancer's public address."
  }

  assert {
    condition     = contains(local.cert_sans, "203.0.113.10")
    error_message = "The load balancer's address must be a certificate SAN on every node."
  }

  assert {
    condition     = length(data.talos_machine_configuration.control_plane.config_patches) == 3 && yamldecode(data.talos_machine_configuration.control_plane.config_patches[2]) == { cluster = { etcd = { advertisedSubnets = ["10.0.0.0/24"] } } }
    error_message = "A three-node control plane must pin etcd's advertised address to the private node subnet."
  }

  assert {
    condition     = jsonencode(data.talos_machine_configuration.worker.config_patches) == jsonencode([yamlencode(local.common_machine_patch), yamlencode(local.cluster_patch)])
    error_message = "The etcd patch is the control plane's; workers keep their two patches."
  }

  assert {
    condition     = length([for r in hcloud_firewall.this.rule : r if r.port == "6443"]) == 0
    error_message = "Behind the load balancer, the nodes must not answer 6443 on their public addresses."
  }

  assert {
    condition     = lookup(hcloud_firewall.this.labels, "alethia.io/control-plane-count", "") == "3"
    error_message = "A three-node control plane must record its size on the firewall."
  }

  assert {
    condition     = output.control_plane_nodes.count == 3 && output.control_plane_nodes.api_load_balancer && output.control_plane_nodes.api_load_balancer_ipv4 == "203.0.113.10"
    error_message = "The control_plane_nodes output must say three nodes behind the load balancer."
  }
}

# ── One node (non-production's default): nothing new, the node is the endpoint. ────────────────────
run "one_node_is_unchanged" {
  command = apply

  variables {
    environment         = "dev"
    control_plane_count = 1
  }

  assert {
    condition = (
      length(hcloud_server.control_planes) == 1 && length(hcloud_load_balancer.api) == 0 && length(hcloud_load_balancer_network.api) == 0 &&
      length(hcloud_load_balancer_service.api) == 0 && length(hcloud_load_balancer_target.api) == 0 && length(hcloud_placement_group.control_plane) == 0
    )
    error_message = "One control-plane node must build no load balancer and no placement group."
  }

  assert {
    condition     = local.cluster_endpoint == "https://${hcloud_primary_ip.control_plane_ipv4[0].ip_address}:6443"
    error_message = "With one node, the node is the endpoint, as before."
  }

  assert {
    condition     = jsonencode(local.cert_sans) == jsonencode(distinct(concat(local.control_plane_public_ips, local.control_plane_private_ips, ["127.0.0.1"])))
    error_message = "With one node, the certificate SANs must be exactly the list they were before #10725."
  }

  assert {
    condition     = jsonencode(data.talos_machine_configuration.control_plane.config_patches) == jsonencode([yamlencode(local.common_machine_patch), yamlencode(local.cluster_patch)])
    error_message = "With one node, the control plane's Talos patches must be exactly the two they were."
  }

  assert {
    condition     = length([for r in hcloud_firewall.this.rule : r if r.port == "6443" && contains(r.source_ips, "0.0.0.0/0")]) == 1
    error_message = "With one node, the node stays the endpoint and keeps its 6443 rule."
  }

  assert {
    condition     = jsonencode(hcloud_firewall.this.labels) == jsonencode(local.default_labels)
    error_message = "A single-node cluster writes no control-plane record."
  }

  assert {
    condition     = alltrue([for s in hcloud_server.control_planes : s.placement_group_id == null])
    error_message = "A single-node control plane is in no placement group."
  }
}

# ── THE EXISTING-CLUSTER RULE: a production cluster built as one node before #10725, deployed again at
#    the new production default (3, not chosen by a person). It keeps one node and plans exactly what it
#    planned before: same servers, no load balancer, no placement group, same endpoint, same SANs, same
#    Talos patches, same firewall rules and labels. checks.tf warns.
run "existing_single_node_cluster_plans_no_change" {
  command = plan

  override_data {
    target = data.hcloud_servers.control_plane_existing
    values = {
      servers = [{
        id                = 9101, name = "acme-prod-cp-1", status = "running", server_type = "cpx22", image = "", location = "fsn1", datacenter = "fsn1-dc14",
        backup_window     = "", backups = false, delete_protection = false, rebuild_protection = false, rescue = "", iso = "", placement_group_id = 0,
        primary_disk_size = 80, ipv4_address = "", ipv6_address = "", ipv6_network = "", firewall_ids = [4142],
        labels            = { cluster = "acme-prod", role = "control-plane" }
        network           = [{ ip = "10.0.0.101", network_id = 4141, alias_ips = [], mac_address = "" }]
      }]
    }
  }

  override_data {
    target = data.hcloud_firewalls.control_plane_record
    values = {
      firewalls = [{ id = 4142, apply_to = [], rule = [], name = "acme-prod", labels = { cluster = "acme-prod" } }]
    }
  }

  variables {
    control_plane_count          = 3
    control_plane_count_explicit = false
  }

  expect_failures = [check.control_plane_size_kept]

  assert {
    condition     = local.control_plane_legacy && local.control_plane_count == 1 && local.control_plane_count_kept
    error_message = "An existing one-node cluster must keep one control-plane node at the new production default."
  }

  assert {
    condition     = keys(hcloud_server.control_planes) == ["acme-prod-cp-1"] && length(hcloud_primary_ip.control_plane_ipv4) == 1
    error_message = "The existing control-plane server and its IP must be the only ones planned (no new server, no renamed key)."
  }

  assert {
    condition = (
      length(hcloud_load_balancer.api) == 0 && length(hcloud_load_balancer_network.api) == 0 && length(hcloud_load_balancer_service.api) == 0 &&
      length(hcloud_load_balancer_target.api) == 0 && length(hcloud_placement_group.control_plane) == 0
    )
    error_message = "An existing one-node cluster must get no load balancer and no placement group from a deploy."
  }

  assert {
    condition     = alltrue([for s in hcloud_server.control_planes : s.placement_group_id == null])
    error_message = "The existing control-plane server must not be moved into a placement group."
  }

  assert {
    condition     = jsonencode(local.cert_sans) == jsonencode(distinct(concat(local.control_plane_public_ips, local.control_plane_private_ips, ["127.0.0.1"])))
    error_message = "The existing cluster's certificate SANs must be exactly the list it had."
  }

  assert {
    condition     = jsonencode(data.talos_machine_configuration.control_plane.config_patches) == jsonencode([yamlencode(local.common_machine_patch), yamlencode(local.cluster_patch)])
    error_message = "The existing cluster's control-plane Talos patches must be exactly the two it had (no etcd patch, so no config push)."
  }

  assert {
    condition     = jsonencode(data.talos_machine_configuration.worker.config_patches) == jsonencode(data.talos_machine_configuration.control_plane.config_patches)
    error_message = "The existing cluster's worker patches must still equal the control plane's."
  }

  assert {
    condition     = jsonencode(hcloud_firewall.this.labels) == jsonencode(local.default_labels)
    error_message = "The existing cluster's firewall labels must not change (no record is written)."
  }

  assert {
    condition     = length([for r in hcloud_firewall.this.rule : r if r.port == "6443" && contains(r.source_ips, "0.0.0.0/0")]) == 1 && length(hcloud_firewall.this.rule) == 6
    error_message = "The existing cluster's firewall rules must be the six it had, 6443 included."
  }

  assert {
    condition     = !local.api_lb_enabled && local.api_endpoint_host == local.control_plane_public_ip
    error_message = "The existing cluster's endpoint must stay its control-plane node."
  }
}

# ── A person asks for three on that same running one-node cluster: refused with a sentence, never a
#    rebuild of the control plane or its etcd data. ─────────────────────────────────────────────────
run "existing_single_node_cluster_refuses_an_explicit_three" {
  command = plan

  override_data {
    target = data.hcloud_servers.control_plane_existing
    values = {
      servers = [{
        id                = 9101, name = "acme-prod-cp-1", status = "running", server_type = "cpx22", image = "", location = "fsn1", datacenter = "fsn1-dc14",
        backup_window     = "", backups = false, delete_protection = false, rebuild_protection = false, rescue = "", iso = "", placement_group_id = 0,
        primary_disk_size = 80, ipv4_address = "", ipv6_address = "", ipv6_network = "", firewall_ids = [4142],
        labels            = { cluster = "acme-prod", role = "control-plane" }
        network           = [{ ip = "10.0.0.101", network_id = 4141, alias_ips = [], mac_address = "" }]
      }]
    }
  }

  variables {
    control_plane_count          = 3
    control_plane_count_explicit = true
  }

  expect_failures = [hcloud_firewall.this]
}

# ── A three-node cluster whose first apply failed after one control-plane server: the record says 3,
#    so the retry finishes three — it is not read as an existing one-node cluster. ──────────────────
run "a_recorded_three_node_cluster_finishes_as_three" {
  command = plan

  override_data {
    target = data.hcloud_servers.control_plane_existing
    values = {
      servers = [{
        id                = 9101, name = "acme-prod-cp-1", status = "running", server_type = "cpx22", image = "", location = "fsn1", datacenter = "fsn1-dc14",
        backup_window     = "", backups = false, delete_protection = false, rebuild_protection = false, rescue = "", iso = "", placement_group_id = 4145,
        primary_disk_size = 80, ipv4_address = "", ipv6_address = "", ipv6_network = "", firewall_ids = [4142],
        labels            = { cluster = "acme-prod", role = "control-plane" }
        network           = [{ ip = "10.0.0.101", network_id = 4141, alias_ips = [], mac_address = "" }]
      }]
    }
  }

  override_data {
    target = data.hcloud_firewalls.control_plane_record
    values = {
      firewalls = [{ id = 4142, apply_to = [], rule = [], name = "acme-prod", labels = { cluster = "acme-prod", "alethia.io/control-plane-count" = "3" } }]
    }
  }

  variables {
    control_plane_count = 3
  }

  assert {
    condition     = !local.control_plane_legacy && local.control_plane_count == 3 && length(hcloud_server.control_planes) == 3 && length(hcloud_load_balancer.api) == 1
    error_message = "A recorded three-node cluster must be finished as three, behind its load balancer."
  }
}

# ── A three-node cluster's later jobs carry no tier (the console sends it only while there is no
#    cluster), so they ask for the default of one. It stays three, behind its load balancer, with no
#    warning: that is the normal case, not news. ──────────────────────────────────────────────────────
run "a_recorded_three_node_cluster_keeps_three_on_a_default_one" {
  command = plan

  override_data {
    target = data.hcloud_firewalls.control_plane_record
    values = {
      firewalls = [{ id = 4142, apply_to = [], rule = [], name = "acme-prod", labels = { cluster = "acme-prod", "alethia.io/control-plane-count" = "3" } }]
    }
  }

  variables {
    control_plane_count          = 1
    control_plane_count_explicit = false
  }

  assert {
    condition     = local.control_plane_count == 3 && length(hcloud_server.control_planes) == 3 && length(hcloud_load_balancer.api) == 1 && length(hcloud_placement_group.control_plane) == 1
    error_message = "A recorded three-node cluster must stay three, behind its load balancer, when a later job asks for the default of one."
  }

  assert {
    condition     = coalesce(local.control_plane_established, 0) >= var.control_plane_count
    error_message = "Keeping a LARGER control plane than the default must not raise the size-kept warning."
  }
}

# ── The record wins over a default that changed: a three-node cluster stays three when the request is
#    one (it is never shrunk by a deploy), and a person's explicit one is refused. ───────────────────
run "a_recorded_three_node_cluster_refuses_an_explicit_one" {
  command = plan

  override_data {
    target = data.hcloud_firewalls.control_plane_record
    values = {
      firewalls = [{ id = 4142, apply_to = [], rule = [], name = "acme-prod", labels = { cluster = "acme-prod", "alethia.io/control-plane-count" = "3" } }]
    }
  }

  variables {
    control_plane_count          = 1
    control_plane_count_explicit = true
  }

  expect_failures = [hcloud_firewall.this]
}

# A record on ANOTHER cluster's firewall (same label, different name) is not ours.
run "a_foreign_firewall_record_is_ignored" {
  command = plan

  override_data {
    target = data.hcloud_firewalls.control_plane_record
    values = {
      firewalls = [{ id = 4999, apply_to = [], rule = [], name = "someone-else", labels = { cluster = "acme-prod", "alethia.io/control-plane-count" = "3" } }]
    }
  }

  variables {
    control_plane_count = 1
  }

  assert {
    condition     = local.control_plane_recorded == null && local.control_plane_count == 1 && length(hcloud_load_balancer.api) == 0
    error_message = "A record on a firewall that is not this cluster's must be ignored."
  }
}

# ── Two nodes are refused, with the design contract's sentence. ────────────────────────────────────
run "two_nodes_are_refused" {
  command = plan

  variables {
    control_plane_count = 2
  }

  expect_failures = [var.control_plane_count]
}
