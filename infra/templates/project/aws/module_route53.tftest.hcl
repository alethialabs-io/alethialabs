# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The observable contract of modules/route53: the hosted zone it creates, and the two root outputs
# that read it. The module has no other suite.
#
# The root creates the zone only when it is asked to own one AND DNS is native; otherwise the
# caller's existing zone id is passed through. Both halves are asserted, because a consumer reads
# `route53_zone_id` without knowing which case it is in.

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }

  mock_resource "aws_route53_zone" {
    defaults = {
      zone_id      = "Z0MOCKEDZONE0000001"
      name_servers = ["ns-1.example.net", "ns-2.example.org"]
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

run "a_zone_is_named_by_its_domain" {
  command = plan

  module {
    source = "./modules/route53"
  }

  variables {
    domain      = "apps.example.com"
    environment = "production"
  }

  assert {
    condition     = aws_route53_zone.zone.name == "apps.example.com"
    error_message = "The zone's name is the domain. Got ${aws_route53_zone.zone.name}."
  }

  assert {
    condition     = aws_route53_zone.zone.comment == "Managed DNS zone for apps.example.com (production)"
    error_message = "Got comment '${aws_route53_zone.zone.comment}'."
  }

  assert {
    condition     = aws_route53_zone.zone.tags == tomap({ Name = "apps.example.com" })
    error_message = "With no zone_name the Name tag is the domain."
  }

  assert {
    condition     = length(aws_route53_zone.zone.vpc) == 0
    error_message = "The zone is public: it is attached to no VPC."
  }

  assert {
    condition     = aws_route53_zone.zone.force_destroy == null || aws_route53_zone.zone.force_destroy == false
    error_message = "The zone must not be force-destroyed with records still in it."
  }

  assert {
    condition     = output.zone_id == "Z0MOCKEDZONE0000001" && output.name_servers == tolist(["ns-1.example.net", "ns-2.example.org"])
    error_message = "The module reports the zone's id and its name servers."
  }
}

run "a_zone_name_and_tags_reach_the_zone" {
  command = plan

  module {
    source = "./modules/route53"
  }

  variables {
    domain      = "apps.example.com"
    environment = "production"
    zone_name   = "apps-zone"
    tags        = { team = "platform", Name = "overridden" }
  }

  assert {
    condition     = aws_route53_zone.zone.tags == tomap({ team = "platform", Name = "apps-zone" })
    error_message = "zone_name sets the Name tag, over any Name the caller's tags carry."
  }

  assert {
    condition     = aws_route53_zone.zone.name == "apps.example.com"
    error_message = "zone_name labels the zone; it does not rename it."
  }
}

################################################################################
# Through the root
################################################################################

run "the_root_exports_the_existing_zone_when_it_creates_none" {
  command = plan

  variables {
    dns_hosted_zone = "Z0CALLERSZONE000001"
  }

  assert {
    condition     = length(module.route53) == 0
    error_message = "cloud_dns_enabled defaults to false: no zone is created."
  }

  assert {
    condition     = output.route53_zone_id == "Z0CALLERSZONE000001"
    error_message = "With no created zone, route53_zone_id is the caller's dns_hosted_zone."
  }

  assert {
    condition     = length(output.route53_name_servers) == 0
    error_message = "With no created zone there are no name servers to delegate."
  }
}

run "the_root_exports_the_created_zone" {
  command = plan

  variables {
    cloud_dns_enabled = true
    dns_main_domain   = "apps.example.com"
    dns_hosted_zone   = "Z0CALLERSZONE000001"
  }

  assert {
    condition     = length(module.route53) == 1
    error_message = "cloud_dns_enabled with native DNS must create the zone."
  }

  assert {
    condition     = output.route53_zone_id == "Z0MOCKEDZONE0000001"
    error_message = "A created zone's id replaces dns_hosted_zone in the output."
  }

  assert {
    condition     = output.route53_name_servers == tolist(["ns-1.example.net", "ns-2.example.org"])
    error_message = "A created zone's name servers are exported for delegation."
  }
}

run "the_root_creates_no_zone_when_dns_is_not_native" {
  command = plan

  variables {
    cloud_dns_enabled = true
    dns_provider      = "cloudflare"
    dns_hosted_zone   = "Z0CALLERSZONE000001"
  }

  assert {
    condition     = length(module.route53) == 0
    error_message = "A non-native DNS provider owns the zone; the template must not create one."
  }

  assert {
    condition     = output.route53_zone_id == "Z0CALLERSZONE000001"
    error_message = "With no created zone, route53_zone_id is the caller's dns_hosted_zone."
  }
}

# With no zone created and none named, the template points at no zone: the output is empty rather
# than some zone id the caller never chose, and the plan still holds with DNS off.
run "the_root_names_no_zone_by_default" {
  command = plan

  assert {
    condition     = length(module.route53) == 0 && output.route53_zone_id == ""
    error_message = "dns_hosted_zone defaults to empty: with no created zone, route53_zone_id is empty."
  }
}
