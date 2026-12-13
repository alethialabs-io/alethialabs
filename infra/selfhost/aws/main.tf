# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Alethia, self-hosted on one EC2 instance in YOUR AWS account. The instance boots
# infra/selfhost/modules/bootstrap's cloud-init, which installs the pinned release with
# deploy/install.sh and waits until it is healthy. This file owns only what is AWS's:
#   · the instance (IMDSv2 required, encrypted gp3 root volume);
#   · the security group: 80 and 443 in direct mode, nothing at all in tunnel mode, never SSH;
#   · an Elastic IP, attached before boot: the DNS target in direct mode, egress in both;
#   · admin access through SSM Session Manager, with an instance role that holds
#     AmazonSSMManagedInstanceCore (the agent dials out, so no port and no key pair) and, in tunnel
#     mode only, read access to exactly one parameter: the tunnel token;
#   · tunnel mode: the tunnel token as an SSM Parameter Store SecureString under its own KMS key, read
#     by the instance at boot, never written into the user data;
#   · optional DNS: an A record in your own Route 53 zone.
# The default VPC is used. No NAT gateway and no managed service: the root volume holds Postgres and
# the object store, which is the cheapest correct shape for one instance.

locals {
  tunnel = var.ingress_mode == "cloudflare_tunnel"

  # Named from var.name alone, so the boot script knows it at plan time.
  tunnel_token_parameter = "/${var.name}/cloudflare-tunnel-token"

  tags = merge(var.extra_tags, {
    project = "alethia"
    role    = "selfhost-aws"
    managed = "opentofu"
    Name    = var.name
  })

  # Direct mode only: Caddy needs 80 for the ACME HTTP challenge and the redirect, and 443 to serve.
  web_ingress = var.ingress_mode == "cloudflare_tunnel" ? {} : {
    http_v4  = { port = 80, cidr_ipv4 = "0.0.0.0/0", cidr_ipv6 = null }
    https_v4 = { port = 443, cidr_ipv4 = "0.0.0.0/0", cidr_ipv6 = null }
    http_v6  = { port = 80, cidr_ipv4 = null, cidr_ipv6 = "::/0" }
    https_v6 = { port = 443, cidr_ipv4 = null, cidr_ipv6 = "::/0" }
  }
}

data "aws_vpc" "default" {
  default = true
}

data "aws_subnets" "default" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default.id]
  }
  filter {
    name   = "default-for-az"
    values = ["true"]
  }
}

# Ubuntu 24.04 (noble) x86_64 from Canonical. amazon-ssm-agent ships preinstalled, so Session Manager
# works as soon as the instance profile is attached.
data "aws_ami" "ubuntu" {
  most_recent = true
  owners      = ["099720109477"]

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]
  }
  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }
}

# ── Cloudflare tunnel (tunnel mode only) ──────────────────────────────────────
module "tunnel" {
  source = "../modules/cloudflare-tunnel"
  count  = local.tunnel ? 1 : 0

  account_id = var.cloudflare.account_id
  zone_id    = var.cloudflare.zone_id
  domain     = var.domain
  name       = "${var.name}-aws"
}

module "bootstrap" {
  source = "../modules/bootstrap"

  alethia_version = var.alethia_version
  domain          = var.domain
  acme_email      = var.acme_email
  ingress_mode    = var.ingress_mode
  # The token is never in the user data: the instance reads the parameter below with its own role.
  tunnel_token = null
  tunnel_token_source = local.tunnel ? {
    aws_ssm = { parameter_name = local.tunnel_token_parameter, region = var.aws_region }
  } : null
}

# ── Tunnel token (tunnel mode only): SSM Parameter Store, read by the instance role ──────────────
# A customer-managed key rather than aws/ssm, so the role's kms:Decrypt names one key the stack owns
# (aws/ssm exists only after an account's first SecureString, so it cannot be looked up at plan).
resource "aws_kms_key" "tunnel_token" {
  count = local.tunnel ? 1 : 0

  description             = "${var.name}: encrypts the Cloudflare tunnel token parameter"
  enable_key_rotation     = true
  deletion_window_in_days = 7
}

resource "aws_ssm_parameter" "tunnel_token" {
  count = local.tunnel ? 1 : 0

  name        = local.tunnel_token_parameter
  description = "Cloudflare tunnel connector token for ${var.name}; read by the instance at boot."
  type        = "SecureString"
  key_id      = aws_kms_key.tunnel_token[0].arn
  value       = module.tunnel[0].tunnel_token
}

resource "aws_iam_role_policy" "tunnel_token" {
  count = local.tunnel ? 1 : 0

  name = "${var.name}-tunnel-token"
  role = aws_iam_role.instance.id
  # Exactly this parameter, and the key only when SSM decrypts this parameter with it.
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ReadTunnelToken"
        Effect   = "Allow"
        Action   = "ssm:GetParameter"
        Resource = aws_ssm_parameter.tunnel_token[0].arn
      },
      {
        Sid      = "DecryptTunnelToken"
        Effect   = "Allow"
        Action   = "kms:Decrypt"
        Resource = aws_kms_key.tunnel_token[0].arn
        Condition = {
          StringEquals = {
            "kms:ViaService"                      = "ssm.${var.aws_region}.amazonaws.com"
            "kms:EncryptionContext:PARAMETER_ARN" = aws_ssm_parameter.tunnel_token[0].arn
          }
        }
      },
    ]
  })
}

# ── Admin access: SSM Session Manager ─────────────────────────────────────────
data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "instance" {
  name               = var.name
  path               = var.iam_path
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

resource "aws_iam_role_policy_attachment" "ssm_core" {
  role       = aws_iam_role.instance.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "instance" {
  name = var.name
  path = var.iam_path
  role = aws_iam_role.instance.name
}

# ── Network ───────────────────────────────────────────────────────────────────
resource "aws_security_group" "instance" {
  name        = var.name
  description = "Alethia self-host: web in direct mode only; never SSH (admin is SSM)."
  vpc_id      = data.aws_vpc.default.id
}

# Public web ingress is the product in direct mode: Caddy serves HTTPS to the world and answers
# the ACME challenge on 80. Tunnel mode creates none of these.
resource "aws_vpc_security_group_ingress_rule" "web" {
  for_each = local.web_ingress

  security_group_id = aws_security_group.instance.id
  description       = "Alethia web (${each.value.port}) for Caddy"
  ip_protocol       = "tcp"
  from_port         = each.value.port
  to_port           = each.value.port
  cidr_ipv4         = each.value.cidr_ipv4
  cidr_ipv6         = each.value.cidr_ipv6
}

# Image pulls, git, Let's Encrypt, the SSM agent and cloudflared all dial out.
resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.instance.id
  description       = "All egress (images, git, ACME, SSM, tunnel)"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# The instance's network interface, with its Elastic IP attached BEFORE the instance boots. Attaching
# an address to a running instance swaps its public IP, which would cut the installer's downloads.
# Both modes need the address for egress (no NAT gateway); in tunnel mode nothing inbound reaches
# it, because the security group has no ingress rule.
resource "aws_network_interface" "alethia" {
  subnet_id       = sort(data.aws_subnets.default.ids)[0]
  security_groups = [aws_security_group.instance.id]
  description     = "${var.name} primary interface"

  lifecycle {
    precondition {
      condition     = length(data.aws_subnets.default.ids) > 0
      error_message = "The region's default VPC has no default subnet. Create the default VPC (aws ec2 create-default-vpc) or use another region."
    }
  }
}

resource "aws_eip" "alethia" {
  domain            = "vpc"
  network_interface = aws_network_interface.alethia.id
}

# ── The instance ──────────────────────────────────────────────────────────────
resource "aws_instance" "alethia" {
  ami                  = data.aws_ami.ubuntu.id
  instance_type        = var.instance_type
  iam_instance_profile = aws_iam_instance_profile.instance.name
  user_data            = module.bootstrap.cloud_init

  network_interface {
    network_interface_id = aws_network_interface.alethia.id
    device_index         = 0
  }

  metadata_options {
    http_endpoint = "enabled"
    http_tokens   = "required"
  }

  root_block_device {
    volume_size           = var.root_volume_size
    volume_type           = "gp3"
    encrypted             = true
    delete_on_termination = true
  }

  lifecycle {
    precondition {
      condition     = !local.tunnel || (var.cloudflare != null && var.domain != "")
      error_message = "ingress_mode = \"cloudflare_tunnel\" needs domain and cloudflare = { account_id, zone_id }."
    }
    precondition {
      condition     = var.route53_zone_id == null || (!local.tunnel && var.domain != "")
      error_message = "route53_zone_id creates an A record for domain in direct mode: set domain, or pass route53_zone_id = null (tunnel mode makes its own record at Cloudflare)."
    }

    # The root volume IS the data. A newer Ubuntu AMI or an edited cloud-init must never replace
    # the instance: cloud-init runs once, and upgrades go through deploy/install.sh on the instance
    # (README.md, "Upgrade").
    ignore_changes = [ami, user_data]
  }

  # The address must be on the interface before first boot (see aws_network_interface above). In
  # tunnel mode the token and the role's read access exist before the instance first asks for them.
  depends_on = [aws_eip.alethia, aws_ssm_parameter.tunnel_token, aws_iam_role_policy.tunnel_token]
}

resource "aws_route53_record" "alethia" {
  count = !local.tunnel && var.route53_zone_id != null ? 1 : 0

  zone_id = var.route53_zone_id
  name    = var.domain
  type    = "A"
  ttl     = 300
  records = [aws_eip.alethia.public_ip]
}
