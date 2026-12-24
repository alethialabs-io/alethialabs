# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# WHO OWNS A TALOS CACHE ENTRY (image.tf, `lifecycle { destroy = false }` on `imager_image`).
#
# A cache entry is built by the first cluster in a Hetzner project that misses, and every other
# cluster in the project then boots from it. Before this file, the builder's state could DELETE it:
# `tofu destroy` of the builder, or its `count` dropping to 0 when a newer entry answered its lookup,
# took down the image other live environments were created from and had just resolved as their hit.
#
# These runs walk one builder through its life against mocked providers:
#
#   1. a cache MISS is applied: the entry is built, stamped, and held in this state;
#   2. the re-plan that sees its own entry keeps it — #9921's idempotency fix, still intact;
#   3. once ANOTHER cluster's newer entry answers the lookup, the builder lets go of its own image by
#      FORGETTING it, never deleting it. The plan-shape snapshot
#      (testdata/plan-shape/a_newer_entry_from_another_cluster_forgets_the_builders_image.shape) pins
#      the action as `forget`, which no assertion here can read: an assertion sees `length == 0`
#      for a forget and a delete alike;
#   4. that forget applies cleanly.
#
# The teardown itself (`tofu destroy`) is governed by the same literal `destroy = false`, which
# `scripts/check-hetzner-image-cache.mjs` asserts on both shared `imager_image` blocks. `tofu test`
# has no destroy-mode plan (`plan_options.mode` is `normal` or `refresh-only`), so the static guard
# is where the destroy case is held; the runner's `-suppress-forget-errors` is pinned by
# packages/core/tofu/exec_args_test.go.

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
  mock_data "hcloud_firewalls" {
    defaults = { firewalls = [] }
  }
  mock_data "hcloud_servers" {
    defaults = { servers = [] }
  }
}

mock_provider "talos" {
  # The factory URL the build reads. imager validates that image_url is https.
  mock_data "talos_image_factory_urls" {
    defaults = {
      urls = {
        disk_image            = "https://factory.talos.dev/image/mock/v1.13.6/hcloud-amd64.raw.xz"
        disk_image_secureboot = ""
        initramfs             = ""
        installer             = ""
        installer_secureboot  = ""
        iso                   = ""
        iso_secureboot        = ""
        kernel                = ""
        kernel_command_line   = ""
        pxe                   = ""
        uki                   = ""
      }
    }
  }
}

mock_provider "imager" {
  mock_resource "imager_image" {
    defaults = { image_id = "777" }
  }
}

mock_provider "minio" {}

variables {
  project_name      = "acme"
  environment       = "dev"
  region            = "fsn1"
  talos_image_cache = "enabled"
}

# The positive control: the project can see the public system images, so an empty cache lookup is a
# real miss (image.tf, precondition 1).
override_data {
  target = data.hcloud_images.cache_lookup_probe
  values = {
    images = [
      {
        id                    = 1
        architecture          = "x86"
        created               = "2026-10-01T00:00:00+00:00"
        deprecated            = ""
        deprecation_announced = ""
        is_deprecated         = false
        unavailable_after     = ""
        description           = "Debian 12"
        name                  = ""
        os_flavor             = "debian"
        os_version            = "12"
        rapid_deploy          = false
        type                  = "system"
        labels                = {}
      },
    ]
  }
}

# ── 1. A miss builds the entry, stamps it as this cluster's build, and holds it in state. ─────────
run "a_cache_miss_builds_and_holds_the_entry" {
  command = apply

  override_data {
    target = data.hcloud_images.talos_cache
    values = { images = [] }
  }

  assert {
    condition     = length(imager_image.amd64) == 1 && local.image_id_amd64 == "777"
    error_message = "A cache miss must build the shared entry and boot from it."
  }

  assert {
    condition     = length(imager_image.amd64_cluster) == 0
    error_message = "With the cache enabled, the per-cluster (destroyed-with-its-cluster) image must not be built."
  }

  assert {
    condition     = imager_image.amd64[0].labels["alethia.io/talos-built-by"] == "acme-dev" && !contains(keys(imager_image.amd64[0].labels), "cluster")
    error_message = "The entry must record its builder and carry no `cluster` label (a run's teardown sweep must not reach it)."
  }
}

# ── 2. The re-plan that sees its own entry keeps it (#9921: the second plan after apply is empty). ─
run "the_builders_replan_keeps_its_own_entry" {
  command = plan

  override_data {
    target = data.hcloud_images.talos_cache
    values = {
      images = [
        {
          id                    = 777
          architecture          = "x86"
          created               = "2026-12-24T00:00:00+00:00"
          deprecated            = ""
          deprecation_announced = ""
          is_deprecated         = false
          unavailable_after     = ""
          description           = "alethia-talos-v1.13.6-amd64-830041721bf1bd49d6070de145372388"
          name                  = ""
          os_flavor             = "unknown"
          os_version            = ""
          rapid_deploy          = false
          type                  = "snapshot"
          labels = {
            "alethia.io/cache"           = "talos-image"
            "alethia.io/talos-version"   = "v1.13.6"
            "alethia.io/talos-location"  = "fsn1"
            "alethia.io/talos-schematic" = "830041721bf1bd49d6070de145372388"
            "alethia.io/talos-arch"      = "x86"
            "alethia.io/talos-built-by"  = "acme-dev"
            os                           = "talos"
          }
        },
      ]
    }
  }

  assert {
    condition     = !local.talos_image_cache_hit.amd64 && length(imager_image.amd64) == 1 && local.image_id_amd64 == "777"
    error_message = "The builder must keep the image it built (no hit on its own entry, count stays 1, same id)."
  }
}

# ── 3. A newer entry from ANOTHER cluster: the builder lets go of its image by FORGETTING it. ─────
# Its plan shape is snapshotted (plan-shape.json): the line must read `forget imager_image.amd64[0]`.
# Before `destroy = false` it read `delete`, which removed an image other environments boot from.
run "a_newer_entry_from_another_cluster_forgets_the_builders_image" {
  command = plan

  override_data {
    target = data.hcloud_images.talos_cache
    values = {
      images = [
        {
          id                    = 424242
          architecture          = "x86"
          created               = "2026-12-24T01:00:00+00:00"
          deprecated            = ""
          deprecation_announced = ""
          is_deprecated         = false
          unavailable_after     = ""
          description           = "alethia-talos-v1.13.6-amd64-830041721bf1bd49d6070de145372388"
          name                  = ""
          os_flavor             = "unknown"
          os_version            = ""
          rapid_deploy          = false
          type                  = "snapshot"
          labels = {
            "alethia.io/cache"           = "talos-image"
            "alethia.io/talos-version"   = "v1.13.6"
            "alethia.io/talos-location"  = "fsn1"
            "alethia.io/talos-schematic" = "830041721bf1bd49d6070de145372388"
            "alethia.io/talos-arch"      = "x86"
            "alethia.io/talos-built-by"  = "other-prod"
            os                           = "talos"
          }
        },
      ]
    }
  }

  assert {
    condition     = local.talos_image_cache_hit.amd64 && local.image_id_amd64 == "424242" && length(imager_image.amd64) == 0
    error_message = "Another cluster's entry is a hit: the builder plans no imager_image of its own and resolves the other entry's id."
  }
}

# ── 4. ...and that forget APPLIES: the builder's state no longer holds the shared image. ──────────
# The object itself is untouched (a forget makes no provider call), so the clusters booted from it
# keep it. This also leaves nothing for the file's own teardown to forget.
run "the_forget_applies_and_the_state_lets_go" {
  command = apply

  override_data {
    target = data.hcloud_images.talos_cache
    values = {
      images = [
        {
          id                    = 424242
          architecture          = "x86"
          created               = "2026-12-24T01:00:00+00:00"
          deprecated            = ""
          deprecation_announced = ""
          is_deprecated         = false
          unavailable_after     = ""
          description           = "alethia-talos-v1.13.6-amd64-830041721bf1bd49d6070de145372388"
          name                  = ""
          os_flavor             = "unknown"
          os_version            = ""
          rapid_deploy          = false
          type                  = "snapshot"
          labels = {
            "alethia.io/cache"           = "talos-image"
            "alethia.io/talos-version"   = "v1.13.6"
            "alethia.io/talos-location"  = "fsn1"
            "alethia.io/talos-schematic" = "830041721bf1bd49d6070de145372388"
            "alethia.io/talos-arch"      = "x86"
            "alethia.io/talos-built-by"  = "other-prod"
            os                           = "talos"
          }
        },
      ]
    }
  }

  assert {
    condition     = length(imager_image.amd64) == 0 && local.image_id_amd64 == "424242"
    error_message = "After the forget applies, the state holds no imager_image and the cluster resolves the shared entry."
  }
}
