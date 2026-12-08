<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# infra/selfhost/azure

Alethia on one Linux VM in your own Azure subscription. `tofu apply` creates the VM, and the VM
installs a pinned release and reports whether it is healthy. Nothing in this stack belongs to
Alethia Labs: the state, the DNS zone and the Cloudflare account (in tunnel mode) are all yours.

The VM boots [`../modules/bootstrap`](../modules/bootstrap/README.md). That module installs Docker
and runs `deploy/install.sh` from tag `v<alethia_version>`, then waits for `/api/health` and for
the bundled runner.

## What it creates

Everything is in one new resource group, named by `name` (default `alethia-selfhost`).

| Resource | Why |
|---|---|
| Linux VM, Ubuntu 24.04 x86_64 Gen2, `Standard_D2s_v5` | Runs the compose bundle. Trusted Launch, encryption at host, password login disabled. |
| StandardSSD OS disk, 64 GiB | Holds Postgres and the object store. |
| Network security group | Direct mode: 80 and 443 allowed. Tunnel mode: no inbound Allow rule. Never 22. |
| Standard static public IP | Serves the web in direct mode; carries egress in both modes. |
| Virtual network and subnet | `10.20.0.0/16`, one `/24`. |
| Azure DNS A record (optional) | Only when you pass `dns_zone`. |
| Cloudflare tunnel and CNAME (tunnel mode) | Through [`../modules/cloudflare-tunnel`](../modules/cloudflare-tunnel). |
| Key Vault, user-assigned identity (tunnel mode) | The tunnel token is a Key Vault secret. The VM reads it with the identity, which holds `Key Vault Secrets User` on that vault only. |

In direct mode the VM has no managed identity and no role assignment: nothing on it calls an Azure
API. In tunnel mode its one identity can read the secrets of one vault, and nothing else.

## Before the first apply

Encryption at host needs a feature registered once per subscription:

```sh
az feature register --namespace Microsoft.Compute --name EncryptionAtHost
az provider register --namespace Microsoft.Compute
```

The registration is free and is done once per subscription, so the subscription you prove the
stack in needs it too. If you cannot register it, set `encryption_at_host = false`. Managed disks
stay encrypted at rest by the platform either way.

In tunnel mode, the identity that runs `tofu apply` needs to create role assignments on the resource
group (Owner, or User Access Administrator with Contributor). The stack gives that identity
`Key Vault Secrets Officer` on the new vault, so it can write the token.

## Apply

```sh
cp backend.hcl.example backend.hcl            # your own storage account; key alethia-selfhost/azure.tfstate
cp terraform.tfvars.example terraform.tfvars  # alethia_version, domain, dns_zone, ssh_public_key
export ARM_SUBSCRIPTION_ID=<your subscription>
tofu init -backend-config=backend.hcl
tofu plan -out=tfplan
tofu apply tfplan
```

`alethia_version`, `domain`, `dns_zone` and `ssh_public_key` are required. Pass `domain = ""` for a
first look over plain HTTP on the public IP, and `dns_zone = null` to point DNS yourself. Azure
refuses a Linux VM without a key or a password, so the key is required; no rule opens port 22, so
it is usable only from the Serial Console.

## Ingress

- **`direct`** (default). Ports 80 and 443 are allowed, and Caddy obtains the certificate from
  Let's Encrypt. Point `domain` at the `public_ip` output, or pass `dns_zone`.
- **`cloudflare_tunnel`**. No inbound Allow rule exists. cloudflared runs on the VM as the systemd
  service `cloudflared-alethia` and dials out to Cloudflare, which terminates TLS. Set
  `cloudflare = { account_id, zone_id }` and export `CLOUDFLARE_API_TOKEN` (Tunnel edit and DNS
  edit). The stack creates the tunnel and a proxied CNAME for `domain`.

The tunnel token is not in the custom data. It is a secret in a Key Vault the stack creates, with
Azure RBAC, purge protection and a 7-day soft-delete window. The VM has a user-assigned identity with
`Key Vault Secrets User` on that vault only. Before cloudflared starts, the service
`cloudflared-alethia` gets a Key Vault token for that identity from the instance metadata service,
reads the secret and writes it to `/etc/cloudflared/alethia.env`, which only root can read. To rotate
the token, set a new secret version and restart the service. The token is also in the OpenTofu state,
so protect the state backend.

## Did it work?

The boot takes about ten minutes. Then:

```sh
$(tofu output -raw boot_status_command)
```

It prints `healthy`, or `failed: <reason>`. The full boot log is
`/var/log/cloud-init-output.log`; read it with `az vm run-command invoke` or from the Serial
Console.

## Upgrade

cloud-init runs once. A later `alethia_version` changes nothing on a running VM: the stack ignores
changes to the custom data, because a change there replaces the VM and its OS disk with the data on
it. Upgrade on the VM instead:

```sh
az vm run-command invoke -g <resource group> -n <vm> --command-id RunShellScript \
  --scripts 'cd /opt/alethia && REF=v<new version> ALETHIA_VERSION=<new version> sh deploy/install.sh'
```

Then set `alethia_version` to the same value, so that a rebuilt VM installs it.

## Tests

`tests/` proves the stack's promises with mocked providers. It needs no subscription and no
Cloudflare token:

```sh
tofu init -backend=false && tofu test
```
