# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# One public certificate, validated through DNS.
#
# The resource label is part of every existing state address and stays as it is. The certificate is
# issued in the region of the provider configuration the caller passes in.
resource "aws_acm_certificate" "cf_alias" {
  domain_name               = var.domain_name
  subject_alternative_names = var.subject_alternative_names
  validation_method         = "DNS"

  # A certificate in use cannot be deleted, so its replacement has to exist first.
  lifecycle {
    create_before_destroy = true
  }
}

# One validation record for each name the certificate carries, keyed by that name.
#
# A wildcard and its bare domain are given the same validation record by ACM. Keyed by name they are
# two instances writing one identical record, which is why overwriting has to be allowed.
resource "aws_route53_record" "cert_validation" {
  for_each = {
    for option in aws_acm_certificate.cf_alias.domain_validation_options : option.domain_name => option
  }

  zone_id         = var.r53_zone_id
  name            = each.value.resource_record_name
  type            = each.value.resource_record_type
  records         = [each.value.resource_record_value]
  ttl             = 60
  allow_overwrite = true
}

# Completes only when ACM has seen every validation record, so anything that reads the ARN from
# here gets a certificate that is already issued.
resource "aws_acm_certificate_validation" "cert" {
  certificate_arn         = aws_acm_certificate.cf_alias.arn
  validation_record_fqdns = [for record in aws_route53_record.cert_validation : record.fqdn]
}
