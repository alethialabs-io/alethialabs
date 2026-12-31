# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# When GKE may upgrade the cluster on its own, and what it may not upgrade.
#
# Every GKE release channel upgrades the control plane automatically, minors included, and with no
# maintenance window GKE also picks the time. The cluster's recorded version (gke_cluster_version,
# sent as min_master_version) is then a floor, not what runs. The template states both halves:
#
#   * a recurring maintenance window (gke_maintenance_window), so automatic work happens at a known
#     time, and
#   * a "no minor upgrades" exclusion that lasts until the running minor's end of support
#     (gke_block_minor_upgrades), so patch and node upgrades still arrive in that window while a
#     minor upgrade happens only when gke_cluster_version changes.
#
# The exclusion's start time must be now or later when GKE receives it, and it is a required field.
# A literal in the past is refused; a timestamp taken at every plan would change every plan. So it
# is taken ONCE, when the exclusion is first planned, and kept in state by terraform_data with its
# input ignored afterwards. It is set a day after the plan because an approved plan can be applied
# well after it was made; until then, automatic upgrades can still only start inside the window.

locals {
  gke_minor_exclusion_enabled = var.provision_gke && var.gke_block_minor_upgrades
}

resource "terraform_data" "gke_minor_exclusion_start" {
  count = local.gke_minor_exclusion_enabled ? 1 : 0

  input = timeadd(plantimestamp(), "24h")

  lifecycle {
    ignore_changes = [input]
  }
}

locals {
  # What the cluster module renders as its maintenance_policy. One object, built here, so a root
  # tofu test can pin it (the module's cluster resource cannot be read from a test).
  gke_maintenance_policy = {
    window = var.gke_maintenance_window
    minor_exclusion = local.gke_minor_exclusion_enabled ? {
      name       = "alethia-no-minor-upgrades"
      start_time = one(terraform_data.gke_minor_exclusion_start[*].output)
      scope      = "NO_MINOR_UPGRADES"
      end        = "UNTIL_END_OF_SUPPORT"
    } : null
  }
}
