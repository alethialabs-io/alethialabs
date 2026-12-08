<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# modules/bootstrap

The cloud-init every `infra/selfhost/<cloud>` stack boots its VM with. It has no provider and
creates nothing; it renders one `#cloud-config` document (`cloud_init` output) that a wrapper
passes to its VM.

On first boot, as root, the VM:

1. installs Docker;
2. clones the repository at tag `v<alethia_version>` and runs `deploy/install.sh` with
   `REF=v<alethia_version>` and `ALETHIA_VERSION=<alethia_version>`. The installer generates every
   instance secret, runs preflight and starts the bundle;
3. in `cloudflare_tunnel` mode, sets the public `https://<domain>` URLs and runs cloudflared as the
   host systemd service `cloudflared-alethia`. The token is in `/etc/cloudflared/alethia.env`,
   readable by root only. The compose bundle is unchanged;
4. waits until the console answers `/api/health` and the bundled runner is online, for up to
   `health_timeout_seconds`.

The outcome is in `/var/lib/alethia-bootstrap/status`: `healthy`, or `failed: <reason>`.

## Where the tunnel token comes from

- **`tunnel_token_source`** (AWS and Azure): the token is not in the user data. The wrapper stores it
  in the cloud's secret store, and the module installs `/usr/local/sbin/alethia-tunnel-token`, which
  the service runs as root before every start (`ExecStartPre=+`). It reads the token with the VM's
  own identity and writes the root-only file:
  - `aws_ssm = { parameter_name, region }`: an SSM Parameter Store `SecureString`, read with the
    instance role's credentials from IMDSv2;
  - `azure_key_vault = { vault_name, secret_name, identity_client_id }`: a Key Vault secret, read with
    the user-assigned identity through IMDS.

  A restart of `cloudflared-alethia` reads the current value, so rotating the token is a new value in
  the store and a restart. The script uses only the Python standard library, so it needs no cloud CLI
  on the VM, and it never prints the token.
- **`tunnel_token`**: for a cloud with no secret store the VM can reach with its own identity. The
  token is written into the user data as the root-only file.

In `cloudflare_tunnel` mode exactly one of the two is set; in direct mode neither is.

`alethia_version` is required and must be a release version: `latest`, `main` and a leading `v`
are refused. Every other input is passed by the wrapper; `domain`, `acme_email` and `tunnel_token`
have no default, so the wrapper decides them. `tunnel_token_source` defaults to null.

Tests: `tofu init -backend=false && tofu test`.

The two other modules here are `cloudflare-tunnel`, the Cloudflare half of tunnel mode, and
`source-scan`, a test helper that reads a stack's files and is never deployed.
