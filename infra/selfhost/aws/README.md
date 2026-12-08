<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# infra/selfhost/aws

Alethia on one EC2 instance in your own AWS account. `tofu apply` creates the instance, and the
instance installs a pinned release and reports whether it is healthy. Nothing in this stack belongs
to Alethia Labs: the state, the DNS zone and the Cloudflare account (in tunnel mode) are all yours.

The instance boots [`../modules/bootstrap`](../modules/bootstrap/README.md). That module installs
Docker and runs `deploy/install.sh` from tag `v<alethia_version>`, then waits for `/api/health` and
for the bundled runner.

## What it creates

| Resource | Why |
|---|---|
| EC2 instance, Ubuntu 24.04 x86_64, `t3.large` | Runs the compose bundle. IMDSv2 is required. |
| Encrypted gp3 root volume, 40 GiB | Holds Postgres and the object store. |
| IAM role and instance profile | `AmazonSSMManagedInstanceCore`, for Session Manager. In tunnel mode also `ssm:GetParameter` on the tunnel token parameter and `kms:Decrypt` on its key, nothing else. |
| SSM SecureString parameter and KMS key (tunnel mode) | The tunnel token, at `/<name>/cloudflare-tunnel-token`. The key costs about USD 1 a month. |
| Security group | Direct mode: 80 and 443. Tunnel mode: no inbound rule. Never 22. |
| Elastic IP, attached before boot | Direct mode: the address your DNS record points at. Both modes: egress. |
| Route 53 A record (optional) | Only when you pass `route53_zone_id`. |
| Cloudflare tunnel and CNAME (tunnel mode) | Through [`../modules/cloudflare-tunnel`](../modules/cloudflare-tunnel). |

The instance uses the account's default VPC.

## Apply

```sh
cp backend.hcl.example backend.hcl            # your own bucket; key alethia-selfhost/aws.tfstate
cp terraform.tfvars.example terraform.tfvars  # alethia_version, domain, route53_zone_id
tofu init -backend-config=backend.hcl
tofu plan -out=tfplan
tofu apply tfplan
```

`alethia_version`, `domain` and `route53_zone_id` are required. Pass `domain = ""` for a first
look over plain HTTP on the Elastic IP, and `route53_zone_id = null` to point DNS yourself.

## Ingress

- **`direct`** (default). Ports 80 and 443 are open, and Caddy obtains the certificate from
  Let's Encrypt. Point `domain` at the `public_ip` output, or pass `route53_zone_id`.
- **`cloudflare_tunnel`**. No inbound port is open. cloudflared runs on the instance as the
  systemd service `cloudflared-alethia` and dials out to Cloudflare, which terminates TLS. Set
  `cloudflare = { account_id, zone_id }` and export `CLOUDFLARE_API_TOKEN` (Tunnel edit and DNS
  edit). The stack creates the tunnel and a proxied CNAME for `domain`.

The tunnel token is not in the user data. It is an SSM Parameter Store `SecureString`, encrypted
with a KMS key the stack creates. The instance role may read that one parameter
(`ssm:GetParameter`) and decrypt it with that key, only through SSM (`kms:Decrypt` with
`kms:ViaService` and the parameter's encryption context). Before cloudflared starts, the service
`cloudflared-alethia` reads the parameter with the instance role and writes it to
`/etc/cloudflared/alethia.env`, which only root can read. To rotate the token, change the parameter
and restart the service. The token is also in the OpenTofu state, so protect the state backend.

## Did it work?

The boot takes about ten minutes. Then:

```sh
$(tofu output -raw boot_status_command)
```

Read the command's output with `aws ssm get-command-invocation`. It is `healthy`, or
`failed: <reason>`. A shell, with no open port and no key pair:

```sh
aws ssm start-session --target "$(tofu output -raw instance_id)"
sudo tail -n 100 /var/log/cloud-init-output.log
```

## Upgrade

cloud-init runs once. A later `alethia_version` changes nothing on a running instance: the stack
ignores changes to the user data and the AMI, because replacing the instance would destroy the
root volume and the data on it. Upgrade on the instance instead:

```sh
cd /opt/alethia && sudo REF=v<new version> ALETHIA_VERSION=<new version> sh deploy/install.sh
```

Then set `alethia_version` to the same value, so that a rebuilt instance installs it.

## Tests

`tests/` proves the stack's promises with mocked providers. It needs no AWS account and no
Cloudflare token:

```sh
tofu init -backend=false && tofu test
```
