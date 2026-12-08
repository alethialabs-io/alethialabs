# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# S3 backend in the ALETHIA platform account's existing state bucket, under the key
# `alibaba-e2e/terraform.tfstate`. The same bucket holds infra/aws-e2e and infra/e2e-issuer. It is
# deliberately NOT an OSS bucket in the Alibaba account this stack configures (#8999):
#
#   1. RAM, IMS and STS are free, but OSS is a paid service. State in OSS would make the keyless
#      setup wait on the Alibaba account's billing and verification. State in S3 does not.
#   2. The OSS backend locks only if a TableStore instance is also stood up. `use_lockfile` on S3
#      locks with nothing extra.
#   3. The admin AccessKey this stack is applied with is deleted after each apply. State in that
#      account would be unreachable whenever no admin key exists.
#
# Two credentials, kept apart. The backend authenticates with the maintainer's Alethia AWS SSO
# session (AWS_PROFILE=alethia-sso). The alicloud provider reads ALICLOUD_ACCESS_KEY /
# ALICLOUD_SECRET_KEY, which `pnpm creds alibaba-bootstrap` puts in the child's environment:
#
#   AWS_PROFILE=alethia-sso pnpm creds alibaba-bootstrap -- tofu init -backend-config=backend.hcl
terraform {
  backend "s3" {}
}
