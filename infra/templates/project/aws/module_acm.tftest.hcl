# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The observable contract of modules/acm that checks_acm.tftest.hcl does not cover.
#
# That suite proves one validation record per validation option. This one pins the certificate's
# own arguments, each record's fixed arguments, the module's one output, and how the root decides
# whether to build the module, which name it asks for and which zone it validates in.

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }

  mock_resource "aws_acm_certificate" {
    defaults = {
      arn = "arn:aws:acm:us-east-1:270587882865:certificate/mock"
      domain_validation_options = [
        {
          domain_name           = "*.example.com"
          resource_record_name  = "_wildcard.example.com."
          resource_record_type  = "CNAME"
          resource_record_value = "_wildcard-token.acm-validations.aws."
        },
      ]
    }
  }

  mock_resource "aws_route53_zone" {
    defaults = {
      zone_id = "Z0MOCKEDZONE0000001"
    }
  }
}

mock_provider "aws" {
  alias = "virginia"
}

mock_provider "random" {}

# Root inputs, used by the runs that plan the whole template.
variables {
  aws_account_id = "270587882865"
  region         = "us-east-1"
  vpc_cidr       = "10.0.0.0/16"
  environment    = "production"
  project_name   = "alethia-nl"

  provision_eks = false
  provision_ecr = false
  create_rds    = false

  sqs_queues                       = {}
  sns_topics                       = {}
  create_elasticache_redis         = false
  redis_cluster_size               = 1
  redis_cluster_mode_enabled       = false
  redis_instance_type              = "cache.t3.micro"
  redis_engine_version             = "7.1"
  redis_family                     = "redis7"
  redis_allowed_cidr_blocks        = []
  redis_allowed_security_group_ids = []
  redis_cloudwatch_logs_enabled    = false
  custom_secrets                   = []
  ddb_table_configuration          = []
  ddb_global_table_configuration   = []
  waf_logging_enabled              = false
  waf_log_retention_days           = 14
  waf_sampled_requests_enabled     = false
  waf_webacl_cloudwatch_enabled    = false
}

################################################################################
# The module on its own
################################################################################

run "a_certificate_is_dns_validated_in_the_given_zone" {
  command = plan

  module {
    source = "./modules/acm"
  }

  variables {
    domain_name = "*.example.com"
    r53_zone_id = "Z0000000000000000000"
  }

  assert {
    condition     = aws_acm_certificate.cf_alias.domain_name == "*.example.com"
    error_message = "The certificate is issued for domain_name."
  }

  assert {
    condition     = aws_acm_certificate.cf_alias.validation_method == "DNS"
    error_message = "The certificate must validate by DNS; e-mail validation cannot complete unattended."
  }

  assert {
    condition     = length(aws_acm_certificate.cf_alias.subject_alternative_names) == 0
    error_message = "With no subject_alternative_names the certificate carries the one name."
  }

  assert {
    condition = alltrue([
      for r in aws_route53_record.cert_validation :
      r.zone_id == "Z0000000000000000000" && r.ttl == 60 && r.allow_overwrite == true
    ])
    error_message = "Every validation record is written to r53_zone_id with a 60-second TTL and allow_overwrite."
  }

  assert {
    condition     = aws_acm_certificate_validation.cert.certificate_arn == aws_acm_certificate.cf_alias.arn
    error_message = "The validation must wait on this certificate."
  }

  assert {
    condition     = output.acm_certificate_arn == aws_acm_certificate.cf_alias.arn
    error_message = "The module's output is the validated certificate's ARN."
  }
}

# An empty name or an empty zone used to plan cleanly and fail in the middle of the apply. Both are
# refused before anything is planned.
run "an_empty_domain_name_or_zone_is_refused_at_plan" {
  command = plan

  module {
    source = "./modules/acm"
  }

  variables {
    domain_name = ""
    r53_zone_id = ""
  }

  expect_failures = [
    var.domain_name,
    var.r53_zone_id,
  ]
}

################################################################################
# Through the root
################################################################################

run "the_root_builds_no_certificate_by_default" {
  command = plan

  assert {
    condition     = length(module.acm) == 0
    error_message = "acm_certificate_enable defaults to false."
  }

  assert {
    condition     = output.acm_certificate_arn == null
    error_message = "With no certificate the root output is null."
  }
}

run "the_root_exports_the_certificate_it_builds" {
  command = plan

  variables {
    acm_certificate_enable = true
    dns_main_domain        = "example.com"
    dns_hosted_zone        = "Z0CALLERSZONE000001"
  }

  assert {
    condition     = length(module.acm) == 1
    error_message = "acm_certificate_enable with native DNS must build the certificate."
  }

  assert {
    condition     = output.acm_certificate_arn == "arn:aws:acm:us-east-1:270587882865:certificate/mock"
    error_message = "The root output is the module's certificate ARN."
  }
}

run "the_root_builds_no_certificate_when_dns_is_not_native" {
  command = plan

  variables {
    acm_certificate_enable = true
    dns_provider           = "cloudflare"
  }

  assert {
    condition     = length(module.acm) == 0 && output.acm_certificate_arn == null
    error_message = "A certificate validated through Route 53 cannot be built when another provider owns DNS."
  }
}

# The zone the certificate validates in is the created zone when there is one. The module does not
# export its zone, so this run can only show that both are built together and the plan holds; the
# zone id each record receives is asserted in the module-level run above.
run "the_root_builds_the_certificate_alongside_a_created_zone" {
  command = plan

  variables {
    acm_certificate_enable = true
    cloud_dns_enabled      = true
    dns_main_domain        = "example.com"
  }

  assert {
    condition     = length(module.acm) == 1 && length(module.route53) == 1
    error_message = "A created zone and a certificate must plan together."
  }

  assert {
    condition     = output.route53_zone_id == "Z0MOCKEDZONE0000001" && output.acm_certificate_arn != null
    error_message = "Both outputs must resolve."
  }
}
