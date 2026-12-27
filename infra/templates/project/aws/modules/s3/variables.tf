# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

variable "region" {
  type        = string
  description = "AWS region the buckets are created in, for example `us-east-1`. Used only for the three-character region code in the bucket names. It must be a region the module's code table knows, unless region_code is given."

  validation {
    condition     = var.region_code != null || contains(keys(local.region_codes), var.region)
    error_message = "region has no code in the module's region table. Pass region_code, the three-character code used in the bucket names."
  }
}

variable "region_code" {
  type        = string
  default     = null
  description = "Three-character region code used in the bucket names, for example `ue1`. When null, the module looks the code up from region in its own table. The root passes its own code so that the table is kept in one place."

  validation {
    condition     = var.region_code == null || can(regex("^[a-z0-9]{3}$", var.region_code))
    error_message = "region_code must be three lower-case letters or digits, for example `ue1`."
  }
}

variable "environment" {
  type        = string
  description = "Environment name, for example `production`. Part of every bucket name."

  validation {
    condition     = trimspace(var.environment) != ""
    error_message = "environment must not be empty."
  }
}

variable "project_name" {
  type        = string
  description = "Project name, for example `demo`. The first part of every bucket name."

  validation {
    condition     = trimspace(var.project_name) != ""
    error_message = "project_name must not be empty."
  }
}

variable "bucket_configuration" {
  type = list(object({
    bucket_name_suffix      = string
    acl_type                = string
    create_s3_user          = bool
    versioning_enabled      = bool
    sse_algorithm           = string
    store_access_key_in_ssm = optional(bool, true)
    cors_configuration = list(object({
      allowed_headers = list(string)
      allowed_methods = list(string)
      allowed_origins = list(string)
      expose_headers  = list(string)
      max_age_seconds = number
    }))
    logging_bucket_name          = optional(string)
    block_public_acls            = optional(bool)
    block_public_policy          = optional(bool)
    ignore_public_acls           = optional(bool)
    restrict_public_buckets      = optional(bool)
    privileged_principal_arns    = optional(list(map(list(string))))
    privileged_principal_actions = optional(list(string))
  }))
  default     = []
  nullable    = false
  description = <<-EOT
    One entry per bucket. The bucket is named `<project_name>-s3-<region code>-<environment>-<bucket_name_suffix>`,
    and bucket_name_suffix is also its key in state, so changing a suffix replaces the bucket.

    Fields:
    - bucket_name_suffix: last part of the bucket name, for example `assets`. Must be unique and not empty.
    - acl_type: canned ACL, for example `private`. `log-delivery-write` grants the S3 log delivery group write access and is meant for log buckets.
    - create_s3_user: create an IAM user, named like the bucket, with one access key and object read, write and delete access to this bucket only.
    - versioning_enabled: keep object versions.
    - sse_algorithm: default encryption, `AES256`, `aws:kms` or `aws:kms:dsse`. With a KMS algorithm the AWS-managed S3 key is used.
    - store_access_key_in_ssm (default true): with a user, write its access key to SSM Parameter Store under `/<project_name>-s3-<region code>-<environment>-s3-user/<bucket name>/`. When false the key is kept only in state.
    - cors_configuration: CORS rules; may be empty.
    - logging_bucket_name: an existing bucket that receives this bucket's access logs under the prefix `<bucket name>/`. Null turns access logging off.
    - block_public_acls, block_public_policy, ignore_public_acls, restrict_public_buckets: the public access block; null means true.
    - privileged_principal_arns: list of maps from a principal ARN to the key prefixes it may act on, in addition to the bucket itself; null means none.
    - privileged_principal_actions: the S3 actions those principals are given; null means none.

    A bucket is not force-destroyable: destroying it fails while it holds objects.
  EOT

  validation {
    condition     = alltrue([for b in var.bucket_configuration : trimspace(b.bucket_name_suffix) != ""])
    error_message = "bucket_name_suffix must not be empty: it is the end of the bucket name and the bucket's key in state."
  }

  validation {
    condition     = length(distinct([for b in var.bucket_configuration : b.bucket_name_suffix])) == length(var.bucket_configuration)
    error_message = "Each bucket_name_suffix must be unique: two buckets with one suffix would have the same name."
  }

  # The region code is always three characters, so the length is known without it. The name is
  # measured after the same normalisation the bucket module applies (lower case, letters, digits and
  # hyphens only). 63 is the bucket name limit; the IAM user takes the same name and allows 64.
  validation {
    condition = alltrue([
      for b in var.bucket_configuration :
      length(lower(replace("${var.project_name}-s3-xxx-${var.environment}-${b.bucket_name_suffix}", "/[^-a-zA-Z0-9]/", ""))) <= 63
    ])
    error_message = "A bucket name '<project_name>-s3-<region code>-<environment>-<bucket_name_suffix>' must be at most 63 characters. Shorten the suffix."
  }

  validation {
    condition = alltrue([
      for b in var.bucket_configuration : contains([
        "private", "public-read", "public-read-write", "aws-exec-read", "authenticated-read",
        "bucket-owner-read", "bucket-owner-full-control", "log-delivery-write",
      ], b.acl_type)
    ])
    error_message = "acl_type must be an S3 canned ACL: private, public-read, public-read-write, aws-exec-read, authenticated-read, bucket-owner-read, bucket-owner-full-control or log-delivery-write."
  }

  validation {
    condition     = alltrue([for b in var.bucket_configuration : contains(["AES256", "aws:kms", "aws:kms:dsse"], b.sse_algorithm)])
    error_message = "sse_algorithm must be AES256, aws:kms or aws:kms:dsse."
  }

  validation {
    condition = alltrue([
      for b in var.bucket_configuration :
      try(length(b.privileged_principal_arns), 0) == 0 || try(length(b.privileged_principal_actions), 0) > 0
    ])
    error_message = "privileged_principal_arns needs privileged_principal_actions: a principal given no actions gets no access."
  }
}
