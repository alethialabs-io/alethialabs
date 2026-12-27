# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# The three list outputs are ordered by bucket_name_suffix, sorted. The *_by_suffix maps carry the
# same values keyed by suffix, so a caller does not need to know the order.

output "bucket_name" {
  description = "Bucket names, one per bucket, ordered by bucket_name_suffix."
  value       = [for suffix in sort(keys(module.s3_bucket)) : module.s3_bucket[suffix].bucket_id]
}

output "bucket_arn" {
  description = "Bucket ARNs, one per bucket, ordered by bucket_name_suffix."
  value       = [for suffix in sort(keys(module.s3_bucket)) : module.s3_bucket[suffix].bucket_arn]
}

output "regional_domain_name" {
  description = "Regional domain names of the buckets, for example `demo-s3-ue1-production-assets.s3.us-east-1.amazonaws.com`, ordered by bucket_name_suffix."
  value       = [for suffix in sort(keys(module.s3_bucket)) : module.s3_bucket[suffix].bucket_regional_domain_name]
}

output "bucket_name_by_suffix" {
  description = "Map of bucket_name_suffix to bucket name."
  value       = { for suffix, bucket in module.s3_bucket : suffix => bucket.bucket_id }
}

output "bucket_arn_by_suffix" {
  description = "Map of bucket_name_suffix to bucket ARN."
  value       = { for suffix, bucket in module.s3_bucket : suffix => bucket.bucket_arn }
}

output "regional_domain_name_by_suffix" {
  description = "Map of bucket_name_suffix to the bucket's regional domain name."
  value       = { for suffix, bucket in module.s3_bucket : suffix => bucket.bucket_regional_domain_name }
}

output "user_enabled" {
  description = "Map of bucket_name_suffix to whether the bucket has its own IAM user."
  value       = { for suffix, bucket in module.s3_bucket : suffix => bucket.user_enabled }
}

output "user_arn" {
  description = "Map of bucket_name_suffix to the IAM user's ARN; an empty string for a bucket with no user."
  value       = { for suffix, bucket in module.s3_bucket : suffix => bucket.user_arn }
}

output "user_name" {
  description = "Map of bucket_name_suffix to the IAM user's name; an empty string for a bucket with no user."
  value       = { for suffix, bucket in module.s3_bucket : suffix => bucket.user_name }
}

output "access_key_id_ssm_path" {
  description = "Map of bucket_name_suffix to the SSM parameter holding the user's access key id; null when there is no user or the key is not stored in SSM."
  value       = { for suffix, bucket in module.s3_bucket : suffix => bucket.access_key_id_ssm_path }
}

output "secret_access_key_ssm_path" {
  description = "Map of bucket_name_suffix to the SSM parameter holding the user's secret access key; null when there is no user or the key is not stored in SSM."
  value       = { for suffix, bucket in module.s3_bucket : suffix => bucket.secret_access_key_ssm_path }
}
