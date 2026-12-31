# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The GKE maintenance policy (gke_maintenance.tf): a recurring window, and a "no minor upgrades"
# exclusion until end of support, so GKE does not move the cluster to a new minor on its own.
#
# modules/gke cannot be planned under mocked providers (checks_cluster_optional.tftest.hcl records
# why), so the module is replaced by `override_module`, as in nodepools.tftest.hcl, and what the
# module receives is pinned through local.gke_maintenance_policy, the one object its
# maintenance_policy block renders from.

mock_provider "google" {
  # Cloud SQL's private_network reads the VPC self_link, which the provider parses.
  mock_resource "google_compute_network" {
    defaults = {
      self_link = "https://www.googleapis.com/compute/v1/projects/mock-project/global/networks/mock-vpc"
      id        = "projects/mock-project/global/networks/mock-vpc"
    }
  }

  # The Workload Identity bindings (workload-identity.tf) pass a service account's `name` as
  # service_account_id, which the provider parses. Not under test; it must merely parse.
  mock_resource "google_service_account" {
    defaults = {
      name  = "projects/mock-project/serviceAccounts/mock-sa@mock-project.iam.gserviceaccount.com"
      email = "mock-sa@mock-project.iam.gserviceaccount.com"
    }
  }
  mock_data "google_service_account" {
    defaults = {
      name  = "projects/mock-project/serviceAccounts/mock-sa@mock-project.iam.gserviceaccount.com"
      email = "mock-sa@mock-project.iam.gserviceaccount.com"
    }
  }

  # The KMS API guard (secrets-encryption.tf) reads an EMPTY id as "API disabled" and fails closed.
  mock_data "google_project_service" {
    defaults = {
      id = "mock-project/cloudkms.googleapis.com"
    }
  }
}
mock_provider "google-beta" {}
mock_provider "random" {}

# The GKE module, replaced by the outputs the root reads (see the header).
override_module {
  target = module.gke
  outputs = {
    cluster_name           = "gke-ew3-production-alethia"
    cluster_endpoint       = "10.0.0.1"
    cluster_ca_certificate = "bW9jaw=="
    cluster_id             = "projects/mock-project/locations/europe-west3/clusters/gke-ew3-production-alethia"
    node_pool_name         = "gke-ew3-production-alethia-default-pool"
  }
}

variables {
  project_id    = "mock-project"
  region        = "europe-west3"
  environment   = "production"
  project_name  = "alethia"
  provision_gke = true
}

################################################################################
# Defaults
################################################################################

# A cluster planned with nothing set gets a weekend window and the minor exclusion, whose start is
# taken once and kept in state.
run "the_default_cluster_has_a_window_and_blocks_minor_upgrades" {
  command = plan

  assert {
    condition = local.gke_maintenance_policy.window == {
      start_time = "2026-01-03T01:00:00Z"
      end_time   = "2026-01-03T07:00:00Z"
      recurrence = "FREQ=WEEKLY;BYDAY=SA,SU"
    }
    error_message = "The default maintenance window must be Saturdays and Sundays 01:00-07:00 UTC; without one GKE picks the time."
  }

  assert {
    condition = (
      local.gke_maintenance_policy.minor_exclusion.scope == "NO_MINOR_UPGRADES" &&
      local.gke_maintenance_policy.minor_exclusion.end == "UNTIL_END_OF_SUPPORT" &&
      local.gke_maintenance_policy.minor_exclusion.name == "alethia-no-minor-upgrades"
    )
    error_message = "By default the cluster must carry a NO_MINOR_UPGRADES exclusion until end of support, so a minor upgrade happens only when gke_cluster_version changes."
  }

  assert {
    condition     = length(terraform_data.gke_minor_exclusion_start) == 1
    error_message = "The exclusion's start time must be recorded once in state, by terraform_data.gke_minor_exclusion_start."
  }
}

# The exclusion's start is read from the recorded terraform_data value, not from the plan clock, so
# it stays the same on every later plan. (Its value is the plan time plus a day, which GKE needs
# because it refuses a start in the past; plantimestamp() is unknown inside a test, so the value is
# overridden here and only the wiring is asserted.)
run "the_exclusion_start_is_the_recorded_value" {
  command = plan

  override_resource {
    target = terraform_data.gke_minor_exclusion_start
    values = {
      output = "2027-01-02T10:00:00Z"
    }
  }

  assert {
    condition     = local.gke_maintenance_policy.minor_exclusion.start_time == "2027-01-02T10:00:00Z"
    error_message = "The exclusion's start must be terraform_data.gke_minor_exclusion_start's recorded output."
  }
}

################################################################################
# Switches and refusals
################################################################################

run "the_exclusion_can_be_turned_off" {
  command = plan

  variables {
    gke_block_minor_upgrades = false
  }

  assert {
    condition     = local.gke_maintenance_policy.minor_exclusion == null && length(terraform_data.gke_minor_exclusion_start) == 0
    error_message = "With gke_block_minor_upgrades = false there must be no exclusion and no recorded start."
  }
}

run "no_cluster_no_exclusion_start" {
  command = plan

  variables {
    provision_gke = false
  }

  assert {
    condition     = length(terraform_data.gke_minor_exclusion_start) == 0
    error_message = "Without a cluster there is nothing to exclude; no start may be recorded."
  }
}

# GKE requires a window of at least four hours.
run "a_window_shorter_than_four_hours_is_refused" {
  command = plan

  variables {
    gke_maintenance_window = {
      start_time = "2026-01-03T01:00:00Z"
      end_time   = "2026-01-03T04:00:00Z"
      recurrence = "FREQ=WEEKLY;BYDAY=SA,SU"
    }
  }

  expect_failures = [var.gke_maintenance_window]
}

run "a_window_with_no_rrule_is_refused" {
  command = plan

  variables {
    gke_maintenance_window = {
      start_time = "2026-01-03T01:00:00Z"
      end_time   = "2026-01-03T07:00:00Z"
      recurrence = "weekends"
    }
  }

  expect_failures = [var.gke_maintenance_window]
}

run "a_window_with_unparseable_times_is_refused" {
  command = plan

  variables {
    gke_maintenance_window = {
      start_time = "Saturday 01:00"
      end_time   = "Saturday 07:00"
      recurrence = "FREQ=WEEKLY;BYDAY=SA,SU"
    }
  }

  expect_failures = [var.gke_maintenance_window]
}
