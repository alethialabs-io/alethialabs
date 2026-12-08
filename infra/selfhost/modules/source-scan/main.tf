# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Test helper, never deployed: reads a stack's committed source files so a `tofu test` run can assert
# on what is written there (the state key, the absence of hosted resources). It creates nothing.
# A run calls it with `module { source = "../modules/source-scan" }`; OpenTofu 1.10 cannot read a
# test-only variable in an assertion, so the files arrive as this module's output instead.

variable "dir" {
  description = "Stack directory to read, relative to where `tofu test` runs."
  type        = string
}

output "files" {
  description = "Every *.tf and *.example file in dir, by name."
  value = {
    for f in setunion(fileset(var.dir, "*.tf"), fileset(var.dir, "*.example")) :
    f => file("${var.dir}/${f}")
  }
}
