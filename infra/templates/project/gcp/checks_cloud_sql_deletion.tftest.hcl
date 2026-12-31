# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Cloud SQL deletion safety: a final backup is taken whenever the instance is deleted, and a
# production instance refuses deletion until protection is turned off with a reviewed apply (the
# runner refuses a destroy while it is on; packages/core/provisioner/destroy_protected_db.go).
# Values are read off the PLANNED instance through the module's deletion_settings output.
#
# Providers are mocked and the cluster stays off, so this needs no credentials. The mocks are those
# of checks_cloud_sql_server_ca.tftest.hcl.

mock_provider "google" {
  mock_resource "google_compute_network" {
    defaults = {
      self_link = "https://www.googleapis.com/compute/v1/projects/mock-project/global/networks/mock-vpc"
      id        = "projects/mock-project/global/networks/mock-vpc"
    }
  }
  # A KNOWN server CA (a test value, not a real certificate) and the per-instance CA mode, as the
  # API reports them for an instance the template creates.
  mock_resource "google_sql_database_instance" {
    defaults = {
      server_ca_cert = [{
        cert             = "-----BEGIN CERTIFICATE-----\nTEST-CLOUD-SQL-SERVER-CA\n-----END CERTIFICATE-----\n"
        common_name      = "C=US,O=Google\\, Inc,CN=Google Cloud SQL Server CA,dnQualifier=mock"
        create_time      = "2026-01-01T00:00:00Z"
        expiration_time  = "2036-01-01T00:00:00Z"
        sha1_fingerprint = "0000000000000000000000000000000000000000"
      }]
    }
  }
}
mock_provider "google-beta" {}
mock_provider "random" {}

variables {
  project_id   = "mock-project"
  region       = "europe-west3"
  environment  = "production"
  project_name = "alethia-nl"

  provision_gke    = false
  create_cloud_sql = true

  provision_artifact_registry = false
  create_memorystore          = false
  create_memorystore_valkey   = false
  create_pubsub               = false
  create_firestore            = false
  create_cloud_storage        = false
  cloud_dns_enabled           = false
  cloud_armor_enabled         = false
}

run "a_production_instance_is_protected_and_keeps_a_final_backup" {
  command = plan

  assert {
    condition = alltrue([
      module.cloud_sql[0].deletion_settings.deletion_protection == true,
      length(module.cloud_sql[0].deletion_settings.final_backup_config) == 1,
      module.cloud_sql[0].deletion_settings.final_backup_config[0].enabled == true,
      module.cloud_sql[0].deletion_settings.final_backup_config[0].retention_days == 30,
    ])
    error_message = "A production Cloud SQL instance must refuse deletion and keep a final backup for 30 days by default."
  }
}

run "a_non_production_instance_is_unprotected_and_still_keeps_a_final_backup" {
  command = plan

  variables {
    environment = "staging"
  }

  assert {
    condition = alltrue([
      module.cloud_sql[0].deletion_settings.deletion_protection == false,
      length(module.cloud_sql[0].deletion_settings.final_backup_config) == 1,
      module.cloud_sql[0].deletion_settings.final_backup_config[0].enabled == true,
    ])
    error_message = "A non-production Cloud SQL instance must be unprotected by default and still keep a final backup."
  }
}

# The reviewed step before a teardown of a protected instance.
run "the_caller_turns_protection_off_for_a_teardown" {
  command = plan

  variables {
    cloud_sql_deletion_protection = false
  }

  assert {
    condition     = module.cloud_sql[0].deletion_settings.deletion_protection == false
    error_message = "cloud_sql_deletion_protection = false must turn protection off, whatever the stage."
  }
}

run "the_caller_sets_the_final_backup_retention_or_turns_it_off" {
  command = plan

  variables {
    environment                           = "development"
    cloud_sql_deletion_protection         = true
    cloud_sql_final_backup_retention_days = 0
  }

  assert {
    condition = alltrue([
      module.cloud_sql[0].deletion_settings.deletion_protection == true,
      length(module.cloud_sql[0].deletion_settings.final_backup_config) == 0,
    ])
    error_message = "cloud_sql_deletion_protection = true must protect any stage, and a final backup retention of 0 must plan no final backup."
  }
}

run "a_final_backup_retention_over_365_days_is_refused" {
  command = plan

  variables {
    cloud_sql_final_backup_retention_days = 400
  }

  expect_failures = [var.cloud_sql_final_backup_retention_days]
}
