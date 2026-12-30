# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Names derived from project_name and environment (main.tf, servers.tf, network.tf, buckets.tf),
# proven against mocked providers (no credentials, nothing created). The mocks are
# nodepool_hetzner.tftest.hcl's.
#
# A name that fits is left BYTE-IDENTICAL, and so is each server's state address: renaming a server,
# an IP, the network or a bucket replaces it. Only a name that could not be applied takes the
# shortened form: a cluster name over the 63 characters a label value may hold, a server name over
# the 63 a hostname may hold, a bucket name over S3's 63. The expected digests are literals,
# computed outside tofu, so a broken derivation cannot agree with itself.

mock_provider "hcloud" {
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
  environment       = "dev"
  region            = "fsn1"
  talos_image_cache = "disabled"
  buckets           = [{ name = "assets" }]
  # Placeholders: a bucket plan needs a key pair to be set, and the minio provider is mocked.
  hetzner_s3_access_key = "mock-access-key"
  hetzner_s3_secret_key = "mock-secret-key"
  extra_node_pools = [
    {
      name          = "gpu"
      instance_type = "cpx31"
      min_size      = 1
      max_size      = 1
    },
  ]
}

# Today's shape: every name is exactly what it was, and each server's state address is its name.
run "names_that_fit_are_unchanged" {
  command = plan

  assert {
    condition = alltrue([
      local.cluster_name == "acme-dev",
      hcloud_network.this[0].name == "acme-dev",
      hcloud_firewall.this.name == "acme-dev",
      hcloud_firewall.this.labels["cluster"] == "acme-dev",
      hcloud_server.control_planes["acme-dev-cp-1"].name == "acme-dev-cp-1",
      hcloud_server.workers["acme-dev-worker-1"].name == "acme-dev-worker-1",
      hcloud_server.node_pools["gpu-0"].name == "acme-dev-gpu-0",
      hcloud_primary_ip.control_plane_ipv4[0].name == "acme-dev-cp-1-ipv4",
      hcloud_primary_ip.worker_ipv4[0].name == "acme-dev-worker-1-ipv4",
      hcloud_primary_ip.node_pool_ipv4["gpu-0"].name == "acme-dev-gpu-0-ipv4",
      minio_s3_bucket.bucket["assets"].bucket == "acme-dev-assets",
      output.talos_cluster_name == "acme-dev",
    ])
    error_message = "A name that fits must keep the form <project>-<environment>[-<suffix>]."
  }
}

# The longest cluster name whose worker name fits today (52 + "-worker-1" = 61): unchanged.
run "the_longest_names_that_fit_today_are_unchanged" {
  command = plan

  variables {
    project_name = "a-project-name-of-thirty-one-ch"
    environment  = "an-environment-of-20"
  }

  assert {
    condition = alltrue([
      local.cluster_name == "a-project-name-of-thirty-one-ch-an-environment-of-20",
      hcloud_server.control_planes["a-project-name-of-thirty-one-ch-an-environment-of-20-cp-1"].name == "a-project-name-of-thirty-one-ch-an-environment-of-20-cp-1",
      hcloud_server.workers["a-project-name-of-thirty-one-ch-an-environment-of-20-worker-1"].name == "a-project-name-of-thirty-one-ch-an-environment-of-20-worker-1",
      hcloud_server.node_pools["gpu-0"].name == "a-project-name-of-thirty-one-ch-an-environment-of-20-gpu-0",
      hcloud_primary_ip.worker_ipv4[0].name == "a-project-name-of-thirty-one-ch-an-environment-of-20-worker-1-ipv4",
      minio_s3_bucket.bucket["assets"].bucket == "a-project-name-of-thirty-one-ch-an-environment-of-20-assets",
    ])
    error_message = "Server, IP and bucket names that fit must be used as they are."
  }
}

# A 60-character cluster name fits a label, so it is kept; the server names would pass 63, so they
# are shortened to 58 with the suffix kept, and their IPs are "<server>-ipv4" (63). The state
# addresses stay the full form.
run "server_names_over_63_are_shortened" {
  command = plan

  variables {
    project_name = "a-project-name-of-thirty-nine-chars-abc"
    environment  = "an-environment-of-20"
  }

  assert {
    condition = alltrue([
      local.cluster_name == "a-project-name-of-thirty-nine-chars-abc-an-environment-of-20",
      hcloud_firewall.this.labels["cluster"] == "a-project-name-of-thirty-nine-chars-abc-an-environment-of-20",
      hcloud_server.control_planes["a-project-name-of-thirty-nine-chars-abc-an-environment-of-20-cp-1"].name == "a-project-name-of-thirty-nine-chars-abc-an-en-9d7da0e-cp-1",
      hcloud_server.workers["a-project-name-of-thirty-nine-chars-abc-an-environment-of-20-worker-1"].name == "a-project-name-of-thirty-nine-chars-abc-a-9d7da0e-worker-1",
      hcloud_server.node_pools["gpu-0"].name == "a-project-name-of-thirty-nine-chars-abc-an-e-9d7da0e-gpu-0",
      hcloud_primary_ip.control_plane_ipv4[0].name == "a-project-name-of-thirty-nine-chars-abc-an-en-9d7da0e-cp-1-ipv4",
      hcloud_primary_ip.worker_ipv4[0].name == "a-project-name-of-thirty-nine-chars-abc-a-9d7da0e-worker-1-ipv4",
      hcloud_primary_ip.node_pool_ipv4["gpu-0"].name == "a-project-name-of-thirty-nine-chars-abc-an-e-9d7da0e-gpu-0-ipv4",
      minio_s3_bucket.bucket["assets"].bucket == "a-project-name-of-thirty-nine-chars-abc-an-environment-c688609",
    ])
    error_message = "Over-long server and bucket names must take the shortened form."
  }

  assert {
    condition = alltrue([
      for n in concat(
        [for s in hcloud_server.control_planes : s.name], [for s in hcloud_server.workers : s.name], [for s in hcloud_server.node_pools : s.name],
        [for ip in hcloud_primary_ip.control_plane_ipv4 : ip.name], [for ip in hcloud_primary_ip.worker_ipv4 : ip.name], [for ip in hcloud_primary_ip.node_pool_ipv4 : ip.name],
      ) : length(n) <= 63
    ])
    error_message = "Every server and primary IP name must be at most 63 characters."
  }
}

# The longest inputs: a 63-character project name and a 40-character environment.
run "the_longest_inputs_fit" {
  command = plan

  variables {
    project_name = "a-long-project-name-that-is-exactly-sixty-three-characters-long"
    environment  = "an-environment-name-of-forty-characters1"
    worker_count = 2
  }

  assert {
    condition = alltrue([
      local.cluster_name == "a-long-project-name-that-is-exactly-sixty-three-charact-77ecdd7",
      hcloud_network.this[0].name == local.cluster_name,
      hcloud_firewall.this.name == local.cluster_name,
      hcloud_firewall.this.labels["cluster"] == local.cluster_name,
      output.talos_cluster_name == local.cluster_name,
      hcloud_server.control_planes["a-long-project-name-that-is-exactly-sixty-three-charact-77ecdd7-cp-1"].name == "a-long-project-name-that-is-exactly-sixty-thr-d2adc3a-cp-1",
      hcloud_server.workers["a-long-project-name-that-is-exactly-sixty-three-charact-77ecdd7-worker-1"].name == "a-long-project-name-that-is-exactly-sixty-d2adc3a-worker-1",
      hcloud_server.workers["a-long-project-name-that-is-exactly-sixty-three-charact-77ecdd7-worker-2"].name == "a-long-project-name-that-is-exactly-sixty-d2adc3a-worker-2",
      hcloud_server.node_pools["gpu-0"].name == "a-long-project-name-that-is-exactly-sixty-th-d2adc3a-gpu-0",
      minio_s3_bucket.bucket["assets"].bucket == "a-long-project-name-that-is-exactly-sixty-three-charact-6dd93d1",
    ])
    error_message = "A cluster name over 63 characters is cut to 55 with a digest, and every name built on it fits."
  }
}

# The cluster name's boundary: 63 characters is the longest label value and is kept; 64 is cut to 55
# with a digest. (Their server names pass 63 either way, so both runs also take the short servers.)
run "a_63_character_cluster_name_is_unchanged" {
  command = plan

  variables {
    project_name = "a-project-name-of-forty-two-characters-abc"
    environment  = "an-environment-of-20"
  }

  assert {
    condition = alltrue([
      length(local.cluster_name) == 63,
      local.cluster_name == "a-project-name-of-forty-two-characters-abc-an-environment-of-20",
      hcloud_firewall.this.labels["cluster"] == "a-project-name-of-forty-two-characters-abc-an-environment-of-20",
      output.talos_cluster_name == "a-project-name-of-forty-two-characters-abc-an-environment-of-20",
      hcloud_server.control_planes["a-project-name-of-forty-two-characters-abc-an-environment-of-20-cp-1"].name == "a-project-name-of-forty-two-characters-abc-an-7b71b1c-cp-1",
    ])
    error_message = "A 63-character cluster name must be used as it is. Got ${local.cluster_name}."
  }
}

run "a_64_character_cluster_name_is_shortened" {
  command = plan

  variables {
    project_name = "a-project-name-of-forty-three-characters-ab"
    environment  = "an-environment-of-20"
  }

  assert {
    condition = alltrue([
      local.cluster_name == "a-project-name-of-forty-three-characters-ab-an-environm-705ba64",
      hcloud_firewall.this.labels["cluster"] == "a-project-name-of-forty-three-characters-ab-an-environm-705ba64",
      hcloud_server.control_planes["a-project-name-of-forty-three-characters-ab-an-environm-705ba64-cp-1"].name == "a-project-name-of-forty-three-characters-ab-a-17037a4-cp-1",
    ])
    error_message = "A 64-character cluster name is cut to 55 and given a 7-character digest. Got ${local.cluster_name}."
  }
}

# A server name's boundary: with a 58-character cluster name, "<cluster>-cp-1" is 63 and kept (its IP
# name too), while "<cluster>-worker-1" is 67 and shortened.
run "a_63_character_server_name_is_unchanged" {
  command = plan

  variables {
    project_name = "a-project-name-thirty-seven-character"
    environment  = "an-environment-of-20"
  }

  assert {
    condition = alltrue([
      hcloud_server.control_planes["a-project-name-thirty-seven-character-an-environment-of-20-cp-1"].name == "a-project-name-thirty-seven-character-an-environment-of-20-cp-1",
      hcloud_primary_ip.control_plane_ipv4[0].name == "a-project-name-thirty-seven-character-an-environment-of-20-cp-1-ipv4",
      hcloud_server.workers["a-project-name-thirty-seven-character-an-environment-of-20-worker-1"].name == "a-project-name-thirty-seven-character-an-c5437a9-worker-1",
    ])
    error_message = "A 63-character server name must be used as it is, and a 67-character one shortened."
  }
}

# With a 59-character cluster name, "<cluster>-cp-1" is 64 and shortened.
run "a_64_character_server_name_is_shortened" {
  command = plan

  variables {
    project_name = "a-project-name-thirty-seven-characters"
    environment  = "an-environment-of-20"
  }

  assert {
    condition = alltrue([
      hcloud_server.control_planes["a-project-name-thirty-seven-characters-an-environment-of-20-cp-1"].name == "a-project-name-thirty-seven-characters-an-env-1ed55fa-cp-1",
      hcloud_primary_ip.control_plane_ipv4[0].name == "a-project-name-thirty-seven-characters-an-env-1ed55fa-cp-1-ipv4",
    ])
    error_message = "A 64-character server name is shortened to 58 with its suffix kept."
  }
}
