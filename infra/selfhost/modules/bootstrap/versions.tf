# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# No providers: this module only renders text. Every cloud wrapper passes its output to its own VM
# resource as user data or custom data.
terraform {
  required_version = ">= 1.10"
}
