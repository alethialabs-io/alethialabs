# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Classification / cost-sweep label invariants, the same two the Hetzner template holds.

check "classification_base_labels_win" {
  assert {
    condition = alltrue([
      for k, v in local.base_labels : local.default_labels[k] == v
    ])
    error_message = "A classification_tags entry overrode a platform base label in default_labels; base labels must sit on the merge RHS and win (notably `cluster`)."
  }
}

check "classification_labels_present" {
  assert {
    condition = alltrue([
      for k, v in var.classification_tags :
      local.default_labels[k] == v || contains(keys(local.base_labels), k)
    ])
    error_message = "A classification_tags entry was dropped from default_labels; classification/sweep-handle labels must reach the cluster's nodes."
  }
}
