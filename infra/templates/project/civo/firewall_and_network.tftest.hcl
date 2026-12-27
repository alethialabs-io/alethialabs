# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The Civo template's switches, proven against mocked providers (no credentials, nothing created).
# Each fact is asserted with its switch on AND off, so a template that ignored the variable would fail.

# The civo provider validates every id it takes as a UUID, and a generated mock id is not one, so the
# ids that are referenced onward are pinned. The existing network's id is configuration (var.network_id),
# so it is a UUID literal below rather than a mock default.
mock_provider "civo" {
  mock_resource "civo_network" {
    defaults = { id = "11111111-1111-4111-8111-111111111111" }
  }
  mock_resource "civo_firewall" {
    defaults = { id = "22222222-2222-4222-8222-222222222222" }
  }
  mock_resource "civo_object_store_credential" {
    defaults = { id = "33333333-3333-4333-8333-333333333333", access_key_id = "AKMOCK" }
  }
  mock_resource "civo_kubernetes_cluster" {
    defaults = { id = "44444444-4444-4444-8444-444444444444" }
  }
}

variables {
  project_name = "demo"
  environment  = "dev"
}

run "a_default_project_gets_its_own_network_and_a_closed_firewall" {
  command = plan

  assert {
    condition     = length(civo_network.this) == 1 && civo_network.this[0].cidr_v4 == "192.168.0.0/22"
    error_message = "provision_network defaults to true and must create one network on network_cidr."
  }

  assert {
    condition     = civo_firewall.this.create_default_rules == false
    error_message = "Civo's default rules open every port to the internet; the template must not take them."
  }

  assert {
    condition     = civo_kubernetes_cluster.this.write_kubeconfig == false
    error_message = "The admin kubeconfig must not be written into state."
  }

  assert {
    condition     = civo_kubernetes_cluster.this.cluster_type == "k3s" && civo_kubernetes_cluster.this.cni == "cilium"
    error_message = "The cluster must be k3s with Cilium (Talos and Flannel are deprecated on Civo)."
  }
}

run "attaching_an_existing_network_creates_none" {
  command = plan

  variables {
    provision_network = false
    network_id        = "55555555-5555-4555-8555-555555555555"
  }

  assert {
    condition     = length(civo_network.this) == 0
    error_message = "provision_network = false must not create a network."
  }
}

run "the_node_pool_carries_the_worker_count_size_and_sweep_label" {
  command = plan

  variables {
    worker_count        = 3
    civo_node_size      = "g4s.kube.large"
    classification_tags = { "alethia_project-id" = "p1" }
  }

  assert {
    condition     = civo_kubernetes_cluster.this.pools[0].node_count == 3 && civo_kubernetes_cluster.this.pools[0].size == "g4s.kube.large"
    error_message = "worker_count and civo_node_size must reach the default pool."
  }

  assert {
    condition     = civo_kubernetes_cluster.this.pools[0].labels["cluster"] == "demo-dev" && civo_kubernetes_cluster.this.pools[0].labels["alethia_project-id"] == "p1"
    error_message = "The pool must carry the cluster base label and every classification label."
  }
}

run "dns_domain_only_when_alethia_owns_the_zone" {
  command = plan

  variables {
    cloud_dns_enabled = true
    dns_main_domain   = "example.com."
  }

  assert {
    condition     = length(civo_dns_domain_name.this) == 1 && civo_dns_domain_name.this[0].name == "example.com"
    error_message = "cloud_dns_enabled must create the domain, without the trailing dot."
  }
}

run "no_dns_domain_by_default" {
  command = plan

  assert {
    condition     = length(civo_dns_domain_name.this) == 0
    error_message = "No domain may be created unless cloud_dns_enabled is true."
  }
}

run "buckets_share_one_credential" {
  command = plan

  variables {
    buckets = [{ name = "assets" }, { name = "logs", max_size_gb = 1000 }]
  }

  assert {
    condition     = length(civo_object_store_credential.this) == 1 && length(civo_object_store.bucket) == 2
    error_message = "Two buckets must create two object stores and one shared credential."
  }

  assert {
    condition     = civo_object_store.bucket["logs"].max_size_gb == 1000 && civo_object_store.bucket["assets"].name == "demo-dev-assets"
    error_message = "Bucket size and the cluster-namespaced name must reach the object store."
  }
}

run "a_bucket_size_off_the_500_gb_grid_is_refused" {
  command = plan

  variables {
    buckets = [{ name = "odd", max_size_gb = 750 }]
  }

  expect_failures = [var.buckets]
}

# The Civo API refuses a network wider than /22 (floor proof, 2026-12-27).
run "a_network_wider_than_a_22_is_refused" {
  command = plan

  variables {
    network_cidr = "192.168.0.0/16"
  }

  expect_failures = [var.network_cidr]
}

# A node network inside 10.0.0.0/8 collides with Civo Cilium's pod range: the node goes NotReady
# (floor proof, 2026-12-27).
run "a_network_inside_the_pod_range_is_refused" {
  command = plan

  variables {
    network_cidr = "10.0.0.0/22"
  }

  expect_failures = [var.network_cidr]
}
