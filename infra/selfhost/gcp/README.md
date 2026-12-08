<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# infra/selfhost/gcp

Alethia on one Compute Engine VM in your own GCP project. `tofu apply` creates the VM, and the VM
installs a pinned release and reports whether it is healthy. Nothing in this stack belongs to
Alethia Labs: the project, the state, the DNS zone and the Cloudflare account (in tunnel mode) are
all yours.

The VM boots [`../modules/bootstrap`](../modules/bootstrap/README.md). That module installs Docker
and runs `deploy/install.sh` from tag `v<alethia_version>`, then waits for `/api/health` and for the
bundled runner.

## What it creates

| Resource | Why |
|---|---|
| VM, Ubuntu 24.04 x86_64, `e2-standard-2` | Runs the compose bundle. Shielded VM (secure boot, vTPM, integrity monitoring), OS Login, project SSH keys blocked. No service account. |
| pd-balanced boot disk, 40 GiB, its own resource | Holds Postgres and the object store. Encrypted at rest by Compute Engine; pass `boot_disk_kms_key` to use your Cloud KMS key. Not deleted with the VM. |
| VPC and subnet of their own | A new network denies all ingress, and inherits none of the `default` network's rules. |
| Firewall rules | Direct mode: 80 and 443. Both modes: 22 from Google's IAP range (`35.235.240.0/20`) only. Never 22 from the internet. |
| Static external IP | Direct mode: the address your DNS record points at. Both modes: egress (no Cloud NAT). |
| Cloud DNS A record (optional) | Only when you pass `cloud_dns_zone`. |
| Cloudflare tunnel and CNAME (tunnel mode) | Through [`../modules/cloudflare-tunnel`](../modules/cloudflare-tunnel). |

The stack enables no API and grants no IAM role: both change the whole project. Before the first
apply, enable the Compute Engine and IAP APIs, and Cloud DNS when you pass `cloud_dns_zone`:

```sh
gcloud services enable compute.googleapis.com iap.googleapis.com --project <project>
gcloud services enable dns.googleapis.com --project <project>   # only with cloud_dns_zone
```

## Apply

```sh
cp backend.hcl.example backend.hcl            # your own bucket; prefix alethia-selfhost/gcp
cp terraform.tfvars.example terraform.tfvars  # gcp_project, alethia_version, domain, cloud_dns_zone
tofu init -backend-config=backend.hcl
tofu plan -out=tfplan
tofu apply tfplan
```

`gcp_project`, `alethia_version`, `domain`, `cloud_dns_zone` and `boot_disk_kms_key` are required. Pass `domain = ""`
for a first look over plain HTTP on the static IP, and `cloud_dns_zone = null` to point DNS
yourself. Pass `boot_disk_kms_key = null` for Google's key; the key is part of the disk, so decide it
once.

## Ingress

- **`direct`** (default). Ports 80 and 443 are open, and Caddy obtains the certificate from
  Let's Encrypt. Point `domain` at the `public_ip` output, or pass `cloud_dns_zone`.
- **`cloudflare_tunnel`**. No web port is open. cloudflared runs on the VM as the systemd service
  `cloudflared-alethia` and dials out to Cloudflare, which terminates TLS. Set
  `cloudflare = { account_id, zone_id }` and export `CLOUDFLARE_API_TOKEN` (Tunnel edit and DNS
  edit). The stack creates the tunnel and a proxied CNAME for `domain`.

The tunnel token is in the VM's `user-data` metadata, so anyone who can read instance metadata in
the project (`compute.instances.get`) can run a connector for the tunnel.

## Admin access

SSH goes through Identity-Aware Proxy, and OS Login maps your Google identity to a Linux user. Grant
yourself `roles/iap.tunnelResourceAccessor` and `roles/compute.osAdminLogin` on the project, then:

```sh
gcloud compute ssh "$(tofu output -raw instance_name)" --zone <zone> --tunnel-through-iap
```

## Did it work?

The boot takes about ten minutes. Then:

```sh
$(tofu output -raw boot_status_command)
```

It prints `healthy`, or `failed: <reason>`. The full log is `/var/log/cloud-init-output.log` on the
VM.

## Upgrade

cloud-init runs once. A later `alethia_version` changes nothing on a running VM: the stack ignores
changes to the `user-data` metadata, and the boot disk ignores a newer image, because replacing the
disk would destroy the data on it. Upgrade on the VM instead:

```sh
cd /opt/alethia && sudo REF=v<new version> ALETHIA_VERSION=<new version> sh deploy/install.sh
```

Then set `alethia_version` to the same value, so that a rebuilt VM installs it.

`boot_disk_size` can grow in place; grow the filesystem afterwards with `sudo growpart /dev/sda 1
&& sudo resize2fs /dev/sda1`. A smaller size would replace the disk, so the plan shows a replace:
do not apply it.

## Tests

`tests/` proves the stack's promises with mocked providers. It needs no GCP project and no
Cloudflare token:

```sh
tofu init -backend=false && tofu test
```
