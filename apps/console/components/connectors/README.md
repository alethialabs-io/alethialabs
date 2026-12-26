<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# Connectors

One directory for the whole connector surface: the **connections page** (`/{org}/~/connectors`) and
the **connect flows** its one window shows.

It was two. `components/connector/` held the flows and `components/connectors/` held the page, which
meant a connector and the flow it launches lived in sibling directories (#2879). No re-export shims
were left behind — per `CLAUDE.md` §6 a renamed component file is deleted, not aliased.

## The page (redesign 2026-12-26, direction A "Your connections")

One table of what this organization has connected — one row per connection, each cloud account its
own row — under quiet group rows: Clouds, Source, Agents (the viewer's own) and Optional. One **Add
connection** button. One centred **window** that is, in turn, the catalogue picker, a provider's
connect steps, or a connection's manage view. The disconnect confirmation opens above it. There is
no card grid, no view toggle and no right-hand sheet; a healthy row's State cell is empty.

Settings › Connected agents moved here as the Agents group; `~/settings/connected` redirects to
`?kind=agents` (with `?selected=<grant>` becoming `?connector=agent:<grant>`).

### File map

| File | Role |
|------|------|
| `connectors-page.tsx` | The client page: the filter pipeline, the table, the window and what it shows, the writes, and the one-shot params. |
| `connections.ts` | **The list's pure model**, shared by the server read and the client: the row builder (`buildConnectionRows`), kinds and states, the filter (`normalizeConnectionQuery`, `selectConnections`), the facets and the sort text. No React, no server imports. |
| `connections-copy.ts` | The words of a state, kind or health bucket, keyed by value (never by matching an English label), and a state's tone. |
| `connections-table.tsx` | The table, its group rows, each row's menu, and its skeleton rows. |
| `connectors-skeleton.tsx` | The route's pending render, to the table's own metrics. |
| `connectors-url.ts` | **The URL contract**: the overlay params, the legacy params read once, `?disconnect=` parsing. |
| `connect-dialog-parts.tsx` | The window's frame (`ConnectDialogContent`) and header, body and footer — every view is built from them. |
| `connector-picker.tsx` | The Add connection picker: the catalogue as data (`pickerEntries`), searchable and grouped, optional kinds behind one line. |
| `connect-flows.tsx` | The api_key, git (OAuth link or GitHub App hand-off) and agent connect views. |
| `connector-manage.tsx` | The manage views: a connector (cloud accounts, GitHub, bot credentials, classification) and an agent grant. |
| `request-cloud.tsx` | "Request a cloud", through the hosted feedback inbox (`requestCloud`). |
| `start-here.tsx` | A brand-new organization's first screen: cloud, then git, then an agent. |
| `connectors-disconnect-dialog.tsx` | The disconnect confirmation, on `ConfirmAction`. For a cloud account it names the projects that use it and asks for the account's name. |
| `connectors-query.ts` | Catalogue rules: `acceptsNewConnections`, `listedConnectors`, `notPickable`, the GitHub App install route. |
| `connectors-link-error.ts` | The sentence for a failed git-provider connection, shared with `components/repository-selector.tsx`. |
| `connector-icon.tsx`, `git-provider-icon.tsx` | Logo rendering with monogram / mono fallbacks. |

### The URL is the state

```
?search= &kind= &state=        the filters
?add=1                          the picker is open (and the Back target of a flow reached from it)
?connect=<slug>                 a git, api_key or agent (`agent:<app>`) flow, or `request`
?wizard=cloud-connect&step=<c>  a cloud's flow — the wizard engine's own params (`?connect=<cloud>` from a link becomes these)
?connector=<key>&account=<id>   a manage view (a slug, or `agent:<grant>`), and the account to outline
?disconnect=<key>[:<identity>]  the disconnect confirmation
```

Read once and removed: `?github_app=`, `?link_error=` + `?error=`. Retired and translated on arrival:
`?view=`, `?type=cloud`, `?groups=`, `?health=`, `?vendors=`.

## The connect flows

Every cloud connects through **one flow, held in the URL**, on the shared wizard engine
(`lib/wizard/`): `?wizard=cloud-connect&step=<cloud>`. A refresh, Back or a shared link reopens it on
the same cloud, and the cloud's form comes back filled in from its draft. The draft keeps identifiers
only (a role ARN, a GCP project id and number, the Azure ids) and never a token or a pasted
credential config. It opens from the Connectors page (inside the page's one window) and from the
create-project form (its own centred window); both call the same host hook.

Which clouds can be opened is the server's answer (`offeredClouds`, from
`lib/cloud-providers/availability.ts`). Until it arrives the build-time `AVAILABLE_CLOUDS` stands in.
A link naming a cloud that is not offered opens the window on a sentence saying so, with the clouds
that are offered, and never on a form the server would refuse.

Design: the **grayscale design system** (`@repo/ui` on `@repo/brand/tokens.css`). No cards, no
shadows, no reassurance pills — flat hairline sections, status as an icon + label, what is stored
said once in words (`StoredNote`).

| Family | Clouds | Stored |
|--------|--------|--------|
| **Keyless federation** | AWS, GCP, Azure, Alibaba | a public trust identifier (role ARN / WIF config / tenant+subscription) — **no secret** |
| **Token clouds** | Hetzner, DigitalOcean, Civo | the customer's scoped API token, AES-GCM at rest, decrypted only by the console's connection checks and on the runner |

#### How one connect runs

1. `openConnect(integration)` pushes `?wizard=cloud-connect&step=<cloud>`. Opening starts nothing
   on the server, so a person who looks and closes leaves no row.
2. The window mounts that cloud's form with a `ConnectSession`: the cloud, the draft's scope (org +
   cloud), and how to get the pending identity to save into.
3. Connect validates the form, then makes **one round trip**: it takes the host's seeded pending
   identity, or starts one with `startCloudConnect` at that moment, and calls `connectCloudAccount`,
   which saves and verifies. A retry saves into the same identity.
4. A field refusal lands on its field; anything else is said above the button.
5. A verified connect replaces the form with the result and a primary **Done**. The host's
   `onConnected` gets the account at once, before Done, and the draft is cleared.

| File | Role |
|------|------|
| `../cloud-connect/use-cloud-connect.tsx` | **The host hook.** Reads the flow's open state and cloud from the URL, decides which clouds may open, holds the seeded pending identities, and returns `content` (for a host with its own window) and `dialog` (a whole centred window, for a host with none). |
| `../cloud-connect/cloud-connect.wizard.ts` | **The definitions.** One wizard definition per cloud, under the wizard id `cloud-connect`. |
| `../cloud-connect/use-connect-wizard.ts` | `useConnectWizard()` — one cloud's form on the wizard engine, wired to `connectCloudAccount` through `useConnectionTest`. |
| `../cloud-connect/connect-form.tsx` | `ConnectForm` — the frame every cloud's form renders inside. |
| `connection-ui.tsx` | **The shared scaffold.** `ConnectDialogShell` (intro + "How this works" + hairline sections), `MethodTabs`, `Step`, `ConnectStatus`, `StatusCallout`, `InfoNote`, `StoredNote`. |
| `{aws,gcp,azure,hetzner,extra-cloud}-connection.tsx` | **Per-cloud forms**, each inside `ConnectDialogShell` + `ConnectForm`. |
| `api-key-connection.tsx` | The api_key credential form for a pluggable connector. |
| `use-connection-test.ts` | `useConnectionTest()` — one save + verify through `useActionMutation`. |
| `provider-config-fields.tsx` | The generic `provider_config` field renderer (also used by the canvas inspector). |
| `connector-assets.ts` | `useConnectorAssets()` and `CONNECTOR_DOCS_BASE`. |
| `../../lib/cloud-providers/gcp-wif.ts` | Pure WIF helper shared by the server verify and the client form. |

## Clouds a deployment does not offer

The page keeps no list of clouds. `connectors.board` answers `offeredClouds`, and
`connectors-query.ts` turns it into rules: `acceptsNewConnections` (a cloud not offered takes no new
account; its existing accounts keep Re-verify, Rename and Disconnect, and its manage view says why),
`listedConnectors` (a connector that signs in with a cloud identity no offered cloud provides is
left out) and `notPickable` (the picker lists only `active`, offered, configured entries). The server
is what refuses a new connection for a cloud that is not offered.

## Who may change a connection

`connectors.board` answers `canManage`. A viewer without it reads the same page and the same manage
views: one line says they are read-only, and every control that would change something is drawn
disabled with its reason (`DisabledReason` + `MANAGE_DENIED_REASON`). Agents are the exception: a
grant is the viewer's own, so it stays theirs to connect and disconnect.

## Filtering and paging

The page follows the console list standard, both halves (`apps/console/lib/query/README.md`):

```
use-connector-filters (zustand)  →  useFilterUrlSync  →  useDebouncedValue (search)
  →  normalizeConnectionQuery()  →  useConnectionsList(query)  (lib/query/use-connectors-query.ts)
```

The normalized query is the input of `connectors.connections` (`lib/rpc/procedures/connectors.ts`),
a keyset list: the server composes the rows (the board's read plus the viewer's own agent grants),
filters them, pages them through the text keyset contract, and on the first page counts the Kind and
State facets over the **unfiltered** rows. The route prefetches the board and the link's first page.
Both stay live through the `connectors` topic; there is no poll.

## Writes

Every write goes through `useActionMutation` (`lib/actions/`) over a `defineAction` server action,
and invalidates `connectorKeys()` (`connectors-board.ts`) when it settles:

| Write | Action |
|---|---|
| Start a cloud connect (the pending identity a flow binds to) | `startCloudConnect` |
| Save + verify a cloud account | `connectCloudAccount` (one discriminated input per connect method) |
| Re-verify / rename / disconnect a cloud account | `verifyCloudAccount` / `renameCloudAccount` (the manage view's inline form) / `disconnectCloudAccount` |
| Unlink a git provider | `deleteProviderToken` |
| Save / remove an api_key credential | `saveConnectorCredential` / `deleteConnectorCredential` |

The cloud-account actions live in `app/server/actions/identities.ts`. Each authorizes
`manage_identities` and then loads the identity by id through the same scope rule the board reads
with, bound to the addressed org, before the connection library runs.

## The GCP "assembled config" pattern

GCP is the one cloud whose credential is a multi-line JSON blob. Rather than make the user paste it,
the form takes **two fields — Project ID + Project Number** — and the server assembles the
`external_account` config with `buildWifConfig` (the pool/provider/SA names are fixed connector
conventions, so the two IDs fully determine the config).

- **Why the project number is required:** the WIF audience is keyed on the *numeric* project number
  (`//iam.googleapis.com/projects/<NUMBER>/...`), not the ID, and it can't be derived without already
  being authenticated. The ID separately forms the SA email. The setup script prints both.
- **Advanced escape hatch:** a "Paste a credential config instead" toggle accepts a full
  `external_account` config (e.g. `tofu output credential_config`) for custom setups.

`buildWifConfig` lives in a **pure, dep-free module** precisely so both sides share it — never fork it.

## Server side

A connect calls two actions in `app/server/actions/identities.ts`: `startCloudConnect` (a pending
`cloud_identity` row, only when the host seeded none) and `connectCloudAccount`, whose input is one
discriminated arm per connect method (`aws`, `gcp-ids`, `gcp-wif`, `azure`, `alibaba`, `token`).

`connectCloudAccount` hands each arm to its builder in `lib/cloud-providers/connections.ts`:
`saveAwsIdentity`, `saveGcpIdentityFromIds` / `saveGcpIdentity`, `saveAzureIdentity`,
`saveAlibabaIdentity`, `saveTokenCloudIdentity`; `reverifyConnection` and `disconnectIdentity` back
Re-verify and Disconnect. Every save ends in the private `verifyConnectionInline` — an **instant,
server-side** auth + provisioning-permission probe (no runner, no job) that resolves the
`cloud_identity` status to `connected` / `degraded` / `disconnected`. All queries filter by
`provider` to prevent cross-provider leaks.

The create-project page seeds pending identities ahead of time through the per-cloud `initXIdentity`
actions in `app/(private)/dashboard/providers/` (`lib/connectors/cloud-connect-setup.ts`) and passes
them to `useCloudConnect` as `awsSetup` / `gcpSetup` / `azureSetup` / `extraSetup`. The Connectors
page seeds none.

## Assets pipeline (single source of truth)

Setup scripts, CloudFormation templates, and OpenTofu modules live once under `infra/connector/*`
and are **synced** into `apps/console/public/*` by `scripts/sync-connector-assets.mjs` (the `PAIRS`
list). CI runs `scripts/check-connector-assets.mjs` (the `guards` job) to fail the build if any
public copy drifts from its source. **Edit the `infra/connector/` source, then `pnpm
sync:connector-assets`** — never hand-edit the `public/` copy.

## Product docs

Each window's "Docs" link resolves through `connectorDocsHref` (`connect-dialog-parts.tsx`) → `CONNECTOR_DOCS_BASE`
(`/docs/guides/connectors`) → the per-cloud MDX in `apps/docs/content/docs/guides/connectors/`.
Keep those in sync when a flow changes (e.g. the GCP two-field flow lives in `gcp.mdx`).

## Adding a new cloud connect flow

1. Add the setup artifact under `infra/connector/<cloud>/`, register it in the `PAIRS` list in
   `scripts/sync-connector-assets.mjs`, and run `pnpm sync:connector-assets`.
2. Add the cloud's arm to `connectCloudAccount`'s input in `app/server/actions/identities.ts`, and a
   `saveXIdentity` builder in `connections.ts` that ends in `verifyConnectionInline`. Filter every
   query by `provider`.
3. Add its definition to `cloud-connect.wizard.ts`: one step whose id is the cloud's slug, fields
   named as the server arm names them, and a draft that lists identifiers only (or `draft: null`).
   `tests/lib/wizard/definitions.test.ts` checks it is complete and keeps no credential-shaped key.
4. Write `<cloud>-connection.tsx`: take a `ConnectSession`, call `useConnectWizard` with the
   definition and a `toInput` that builds the server arm, and render `ConnectDialogShell` +
   `ConnectForm` with `MethodTabs` / `Step` as the setup needs.
5. Add the cloud to `CONNECT_COPY` and `CloudConnectBody` in `use-cloud-connect.tsx`.
   `CONNECT_COPY` is a `Record` over the connectable clouds, so the compiler names it once the slug
   is in the catalog; the `CloudConnectBody` case is yours to add.
6. Add the docs page under `apps/docs/content/docs/guides/connectors/` and list it in that
   directory's `meta.json`; the `RESERVED_SLUGS`/docs mapping follow automatically.
