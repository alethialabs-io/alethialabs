# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The AWS stack's promises, proven with mocked providers: no AWS account, no Cloudflare token.
#   tofu init -backend=false && tofu test
# from infra/selfhost/aws. Every run plans one ingress mode.

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_vpc" {
    defaults = { id = "vpc-0123456789abcdef0" }
  }
  mock_data "aws_subnets" {
    defaults = { ids = ["subnet-0bbbbbbbbbbbbbbbb", "subnet-0aaaaaaaaaaaaaaaa"] }
  }
  mock_data "aws_ami" {
    defaults = { id = "ami-0123456789abcdef0" }
  }
}
mock_provider "cloudflare" {}
mock_provider "random" {}

variables {
  alethia_version = "1.2.3"
  domain          = "alethia.example.com"
  route53_zone_id = null
}

run "direct_opens_only_web_ports" {
  command = plan

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.web) == 4
    error_message = "direct mode opens 80 and 443, on IPv4 and IPv6."
  }
  assert {
    condition     = alltrue([for r in aws_vpc_security_group_ingress_rule.web : contains([80, 443], r.from_port) && r.to_port == r.from_port && r.ip_protocol == "tcp"])
    error_message = "only 80 and 443 may be open; never 22 or a range."
  }
  assert {
    condition     = length(module.tunnel) == 0
    error_message = "direct mode must create no Cloudflare resource."
  }
  assert {
    condition     = length(aws_route53_record.alethia) == 0
    error_message = "with route53_zone_id = null, no record is created."
  }
}

run "posture_invariants" {
  command = plan

  assert {
    condition     = aws_instance.alethia.metadata_options[0].http_tokens == "required"
    error_message = "IMDSv2 must be required."
  }
  assert {
    condition     = aws_instance.alethia.root_block_device[0].encrypted && aws_instance.alethia.root_block_device[0].volume_type == "gp3"
    error_message = "the root volume must be encrypted gp3."
  }
  assert {
    condition     = aws_network_interface.alethia.subnet_id == "subnet-0aaaaaaaaaaaaaaaa"
    error_message = "the interface goes in the first default subnet, by sorted ID, so the choice is stable."
  }
  assert {
    condition     = aws_iam_role_policy_attachment.ssm_core.policy_arn == "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
    error_message = "the instance role holds AmazonSSMManagedInstanceCore and nothing else."
  }
}

run "direct_installs_the_pinned_release" {
  command = plan

  assert {
    condition     = strcontains(aws_instance.alethia.user_data, "INSTALL_REF='v1.2.3'") && strcontains(aws_instance.alethia.user_data, "ALETHIA_VERSION_PIN='1.2.3'")
    error_message = "the instance must install tag v1.2.3 with ALETHIA_VERSION=1.2.3."
  }
  assert {
    condition     = !strcontains(aws_instance.alethia.user_data, "cloudflared")
    error_message = "direct mode must not install cloudflared."
  }
}

run "direct_with_a_zone_creates_the_record" {
  command = plan

  variables {
    route53_zone_id = "Z0123456789ABCDEFGHIJ"
  }

  assert {
    condition     = length(aws_route53_record.alethia) == 1 && aws_route53_record.alethia[0].type == "A" && aws_route53_record.alethia[0].name == "alethia.example.com"
    error_message = "a zone ID creates the A record for domain."
  }
}

# `apply` against the mocks (nothing real is created): the tunnel token is read from a data source
# that waits on the tunnel's ID, so a plan cannot show the user data yet.
run "tunnel_opens_nothing" {
  command = apply

  variables {
    ingress_mode = "cloudflare_tunnel"
    cloudflare = {
      account_id = "0123456789abcdef0123456789abcdef"
      zone_id    = "fedcba9876543210fedcba9876543210"
    }
  }

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.web) == 0
    error_message = "tunnel mode must open no inbound port."
  }
  assert {
    condition     = length(module.tunnel) == 1
    error_message = "tunnel mode creates the tunnel."
  }
  assert {
    condition     = strcontains(aws_instance.alethia.user_data, "cloudflared-alethia.service")
    error_message = "tunnel mode runs cloudflared as a host service."
  }
}

run "tunnel_without_cloudflare_is_refused" {
  command = plan

  variables {
    ingress_mode = "cloudflare_tunnel"
  }

  expect_failures = [var.cloudflare]
}

run "zone_without_domain_is_refused" {
  command = plan

  variables {
    domain          = ""
    route53_zone_id = "Z0123456789ABCDEFGHIJ"
  }

  expect_failures = [aws_instance.alethia]
}

# Decoupled from the hosted service: the instance is pointed at no hosted domain. The file-level
# half (state key, hosted resources) is tests/source.tftest.hcl.
run "decoupled_from_the_hosted_service" {
  command = plan

  assert {
    condition     = !can(regex("(^|[^@])alethialabs\\.io", aws_instance.alethia.user_data))
    error_message = "the instance must not be pointed at a hosted Alethia domain."
  }
}
