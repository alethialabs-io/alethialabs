# Alethia

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](./LICENSING.md)
[![CI](https://github.com/alethialabs-io/alethialabs/actions/workflows/ci.yml/badge.svg)](https://github.com/alethialabs-io/alethialabs/actions/workflows/ci.yml)
[![coverage](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/alethialabs-io/alethialabs/badges/.github/badges/coverage.json)](./TESTING.md)
[![go coverage](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/alethialabs-io/alethialabs/badges/.github/badges/go-coverage.json)](./TESTING.md)

**Let your coding agent build your cloud. You approve every apply.**

Kubernetes in your own cloud account, from your repo. Only a person can apply. Each apply leaves a
signed receipt.

Alethia is made by Alethia Labs. The product is Alethia; the company is Alethia Labs.

## What it does

1. Alethia reads your repository, or a plain request, and proposes the infrastructure it needs:
   a Kubernetes cluster and the databases, storage and networking around it, with a price.
2. It builds that environment in your own cloud account on AWS, Azure or Hetzner, so the
   resources and the bill stay yours.
3. Your coding agent, the `alethia` CLI or the web console can design and plan a change, and
   every plan is a readable OpenTofu plan you can read before anything happens.
4. No agent and no tool can approve an apply or a destroy: an agent gets an approval link, and a
   person opens it and decides.
5. Each apply leaves a signed receipt of what was checked and what ran, which you can verify
   later.

## Try it

**Hosted.** Sign in at [alethialabs.io](https://alethialabs.io) and follow
[Get started](https://alethialabs.io/docs/get-started).

**No cloud account.** [Scan a public repository](https://alethialabs.io/docs/get-started/quickstart-no-cloud)
and compare its estimated monthly cost on each cloud, in about five minutes.

**From your coding agent, over MCP.** The server is `https://alethialabs.io/api/mcp`. In Claude
Code:

```bash
claude mcp add --transport http alethia https://alethialabs.io/api/mcp
```

Setup for Claude, Codex, Cursor and VS Code is in [Agents](https://alethialabs.io/docs/agents).
The `alethia` CLI works for agents too (`--agent yes` gives JSON output and stable exit codes).
Install it on macOS or Linux with:

```bash
curl -fsSL https://get.alethialabs.io | sh
```

On Windows, `irm https://get.alethialabs.io/install.ps1 | iex`; with Homebrew,
`brew install alethialabs-io/tap/alethia`.

**Self-host.** Run the whole platform (console, docs, Postgres, object storage, runner) as one
Docker Compose bundle on a VM you own:

```bash
curl -fsSL https://get.alethialabs.io/self-host \
  | DOMAIN=alethia.example.com ACME_EMAIL=you@example.com sh
```

See the [self-hosting guide](https://alethialabs.io/docs/self-host) for configuration and
upgrades.

## What is proven

[alethialabs.io/beta](https://alethialabs.io/beta) lists each goal of the beta, whether it is met,
on which cloud, and links every claim to the record in this repository. It is regenerated every
hour.

## What it does not do yet

It is a beta with no outside users yet. It builds Kubernetes and its backing services, not every
kind of infrastructure. Hetzner uses a scoped API token, not keyless sign-in. A receipt shows
what was checked, not that you are compliant.

## What is in this repository

| Path | What it is |
| --- | --- |
| `apps/console` | The web console and API (Next.js, Postgres with Drizzle, Better Auth), including the MCP server |
| `apps/cli` | The `alethia` CLI (Go) |
| `apps/runner` | The runner: claims jobs and runs OpenTofu behind a verification gate (Go) |
| `apps/docs` | The documentation site (Fumadocs) |
| `packages/core` | Shared Go library: cloud providers, OpenTofu templates, the verification gate, drift |
| `packages/` | Shared TypeScript packages (`@repo/ui`, `@repo/brand`, `@repo/format`, …) |
| `infra/templates` | The OpenTofu templates applied into your cloud account |
| `infra/connector` | The scripts that connect a cloud account |
| `deploy/` | The self-host bundle: Compose files, Caddy, Helm chart, `install.sh` |
| `ee/` | Enterprise features, under a commercial licence |

Per-component detail is in [`ARCHITECTURE.md`](./ARCHITECTURE.md), and the testing bar in
[`TESTING.md`](./TESTING.md). To build, test or contribute, read
[`CONTRIBUTING.md`](./CONTRIBUTING.md).

## Licensing

Alethia is open core:

- The core is licensed under the GNU Affero General Public License v3.0 (`AGPL-3.0-only`); see
  [`LICENSE`](./LICENSE).
- Enterprise features under [`ee/`](./ee/) are commercially licensed
  (`LicenseRef-Alethia-Commercial`); production use requires a subscription.
- A few packages are under Apache-2.0 or MIT. The directory-by-directory map is in
  [`LICENSING.md`](./LICENSING.md); third-party attributions are in [`NOTICE`](./NOTICE).

Contributions require signing our [CLA](./cla/); see [`CONTRIBUTING.md`](./CONTRIBUTING.md).
Report security issues as described in [`SECURITY.md`](./SECURITY.md).

© 2026 Alethia Labs. Maintained by [Borislav Borisov](https://github.com/bobikenobi12).
