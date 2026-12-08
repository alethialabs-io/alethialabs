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

`alethia_version` is required and must be a release version: `latest`, `main` and a leading `v`
are refused. Every other input is passed by the wrapper; `domain`, `acme_email` and `tunnel_token`
have no default, so the wrapper decides them.

Tests: `tofu init -backend=false && tofu test`.

The two other modules here are `cloudflare-tunnel`, the Cloudflare half of tunnel mode, and
`source-scan`, a test helper that reads a stack's files and is never deployed.
