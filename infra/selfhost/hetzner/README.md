<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# infra/selfhost/hetzner

Alethia on one Hetzner Cloud server in your own Hetzner project. `tofu apply` creates the server,
and the server installs a pinned release and reports whether it is healthy. Nothing in this stack
belongs to Alethia Labs: the project, the state, the DNS zone and the Cloudflare account (in tunnel
mode) are all yours.

This is not `infra/cp-hetzner`. That directory was the hosted service's own production stack; this
one shares no directory, resource name or state key with it.

The server boots [`../modules/bootstrap`](../modules/bootstrap/README.md). That module installs
Docker and runs `deploy/install.sh` from tag `v<alethia_version>`, then waits for `/api/health` and
for the bundled runner.

## What it creates

| Resource | Why |
|---|---|
| Server, Ubuntu 24.04 x86_64, `cx33` (4 vCPU, 8 GB) | Runs the compose bundle. Its local disk holds Postgres and the object store. Hetzner daily backups are on (`backups`, +20%). |
| SSH key | Yours, for admin access. |
| Firewall, attached when the server is created | Direct mode: 80 and 443. Port 22 only from `ssh_allowed_cidrs`, each no wider than a /16 (IPv4) or /32 (IPv6). Tunnel mode with no ranges: no inbound port at all. |
| Hetzner DNS A record (optional) | Only when you pass `hetzner_dns_zone`. |
| Cloudflare tunnel and CNAME (tunnel mode) | Through [`../modules/cloudflare-tunnel`](../modules/cloudflare-tunnel). |

### Disk encryption

Hetzner Cloud does not encrypt server disks at rest for you, and this stack does not add disk
encryption of its own: the key would have to live on the same host to boot unattended. If your data needs it, run Alethia on a cloud that does (the AWS,
GCP and Azure stacks all encrypt), and keep `backups` on or run `deploy/selfhost/backup.sh` to
storage of your own.

## Apply

```sh
export HCLOUD_TOKEN=...                        # a Read & Write token of your own project
cp backend.hcl.example backend.hcl            # your own S3-compatible bucket; key alethia-selfhost/hetzner.tfstate
cp terraform.tfvars.example terraform.tfvars  # alethia_version, domain, ssh_public_key, ssh_allowed_cidrs, hetzner_dns_zone
tofu init -backend-config=backend.hcl
tofu plan -out=tfplan
tofu apply tfplan
```

`alethia_version`, `domain`, `ssh_public_key`, `ssh_allowed_cidrs` and `hetzner_dns_zone` are
required. Pass `domain = ""` for a first look over plain HTTP on the server's IPv4 address,
`ssh_allowed_cidrs = []` to open no SSH port, and `hetzner_dns_zone = null` to point DNS yourself.
`hetzner_dns_zone` must be a zone in Hetzner DNS in the Cloud Console.

## Ingress

- **`direct`** (default). Ports 80 and 443 are open, and Caddy obtains the certificate from
  Let's Encrypt. Point `domain` at the `public_ip` output, or pass `hetzner_dns_zone`.
- **`cloudflare_tunnel`**. No web port is open. cloudflared runs on the server as the systemd
  service `cloudflared-alethia` and dials out to Cloudflare, which terminates TLS. Set
  `cloudflare = { account_id, zone_id }` and export `CLOUDFLARE_API_TOKEN` (Tunnel edit and DNS
  edit). The stack creates the tunnel and a proxied CNAME for `domain`.

The tunnel token is in the server's user data, so anyone with a token for the Hetzner project can
read it and run a connector for the tunnel.

## Did it work?

The boot takes about ten minutes. With your address in `ssh_allowed_cidrs`:

```sh
$(tofu output -raw boot_status_command)
```

It prints `healthy`, or `failed: <reason>`. With no SSH range, reset the root password with
`hcloud server reset-password <name>`, open the server's console in the Cloud Console and run
`cat /var/lib/alethia-bootstrap/status`. The full log is `/var/log/cloud-init-output.log`.

## Upgrade

cloud-init runs once. A later `alethia_version` changes nothing on a running server: the stack
ignores changes to the user data, the image and the SSH keys, because on Hetzner each of them
replaces the server, and the local disk with the data on it. Upgrade on the server instead:

```sh
cd /opt/alethia && REF=v<new version> ALETHIA_VERSION=<new version> sh deploy/install.sh
```

Then set `alethia_version` to the same value, so that a rebuilt server installs it. A new SSH key
goes into `/root/.ssh/authorized_keys` on the server.

## Tests

`tests/` proves the stack's promises with mocked providers. It needs no Hetzner token and no
Cloudflare token:

```sh
tofu init -backend=false && tofu test
```
