// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { asc, desc, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import type {
	CloudAccount,
	CloudAccountSetup,
	CloudAccountStatus,
	ConnectorCategory,
	ConnectorGroup,
	ConnectorWithConnection,
	GitTokenHealth,
} from "@/app/server/actions/connectors";
import { getValidProviderToken } from "@/app/server/actions/identities";
import {
	buildConnectorsView,
	CONNECTOR_SEARCH_MAX,
	type ConnectorsView,
	type NormalizedConnectorQuery,
} from "@/components/connectors/connectors-query";
import { getPdp } from "@/lib/authz";
import { authorizeRead, currentActor } from "@/lib/authz/guard";
import type { Actor } from "@/lib/authz/types";
import { isCloudOffered, offeredClouds } from "@/lib/cloud-providers/availability";
import { identityWasConfigured } from "@/lib/cloud-providers/identity-configured";
import { needsTrustUpgrade } from "@/lib/cloud-providers/trust-upgrade";
import { computePlatformConfigured } from "@/lib/connectors/cloud-connect-setup";
import { connectorOffered, offerDependsOnTestOrganization } from "@/lib/connectors/listing";
import { isTestOrganization } from "@/lib/test-org/is-test-org";
import { keylessReadiness, workloadSubjectFor } from "@/lib/oidc/assertion-source";
import type { KeylessReadiness } from "@/lib/oidc/keyless-readiness";
import { type GitBotCredentialSummary, listGitBotCredentials } from "@/lib/git/bot-token/store";
import { asGitProvider } from "@/lib/connectors/git-providers";
import { readPairing } from "@/lib/connectors/pairing-server";
import { loadAppCredentials, loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import {
	deriveGitHubAppState,
	type GitHubAppState,
	readLiveInstallations,
} from "@/lib/git/github-app/connector-state";
import { type GitHubInstallRequestView, readPendingInstallRequest } from "@/lib/git/github-app/install-requests";
import { getServiceDb, withScope } from "@/lib/db";
import {
	account,
	cloudIdentities,
	connectorCredentials,
	connectors as connectorsTable,
} from "@/lib/db/schema";
import { query } from "@/lib/rpc/base";
import { getRegionAvailability } from "@/lib/queries/capabilities";
import { keysetTextPageInput } from "@/lib/queries/keyset";
import { queryGitHubAppRepositoriesPage } from "@/lib/queries/github-app-repositories";

/** Maps a catalog category to its presentation group on the connectors page (1:1, exhaustive). */
function groupForCategory(category: ConnectorCategory): ConnectorGroup {
	switch (category) {
		case "cloud":
			return "clouds";
		case "git":
			return "source";
		case "registry":
			return "registries";
		case "helm_registry":
			return "chart_repos";
		case "secrets":
			return "secrets";
		case "observability":
			return "observability";
		case "dns":
			return "dns";
		default: {
			// Exhaustiveness guard: a new connector_category must add its group here — otherwise this
			// fails to compile rather than silently falling through.
			const _exhaustive: never = category;
			return _exhaustive;
		}
	}
}

/** Maps a `cloud_identities.status` onto the account status the UI renders. */
function accountStatus(status: string): CloudAccountStatus {
	switch (status) {
		case "connected":
			return "connected";
		case "degraded":
			return "degraded";
		case "testing":
			return "testing";
		// `disconnected` (access lost) and `failed` both present as a failed verification the user
		// can retry or remove. `pending` only reaches here for a configured row mid-resubmit.
		default:
			return "failed";
	}
}

/**
 * The connector catalog with `actor`'s connection status per connector — the body that used to be
 * the `getConnectorsWithStatus` server action (ADR 0005 D1, #6124).
 *
 * `actor === null` reads the catalog with nothing connected: the callers that resolve an actor
 * best-effort (the mention picker, the agent's tool) keep the behaviour they had. The board passes
 * the actor its entry point resolved, so a failed resolution is a refusal there, never an empty
 * board.
 *
 * WHAT TRAVELS. The catalog row, a health rollup, and per cloud account its name, a short label
 * (account / project / subscription id), its status, missing permissions and last error. Stored
 * credentials are read here only to decide whether an identity was ever configured and to build
 * the label; no secret field, token or encrypted envelope is placed in the result, and no git token
 * value is selected at all.
 *
 * WHICH IDENTITIES. The `scoped_all` RLS policy decides (`withScope`) — the org-shared identities of
 * the actor's org plus the caller's own personal ones — narrowed to the identities that live in the
 * addressed org, the same binding the board's writes apply, so every listed account can be acted on.
 *
 * WHICH CLOUDS. A cloud card is listed when this deployment offers the cloud. A card for a cloud
 * that is not offered is listed only for an org that has a configured account on it, so that
 * account can still be re-verified and removed; the server refuses a new connection for it, and
 * `platformConfigured` is `false` for it. The `connectors` table is not changed.
 *
 * WHICH CONNECTORS. On top of that, a card is listed only when the connector is offered to this
 * organization (lib/connectors/listing.ts): an active row the catalog lists, or any active row for
 * a test organization. A row the catalog does not list (`listed: false`) and every `coming_soon` stub
 * is dropped — from the rows, the facets and the canvas selectors alike, since they all read this —
 * unless the organization already has it connected, which keeps its card so it can be managed.
 */
async function readConnectorsFor(actor: Actor | null): Promise<ConnectorWithConnection[]> {
	// Public catalog — service connection (no owner scope).
	const allConnectors = await getServiceDb()
		.select()
		.from(connectorsTable)
		.orderBy(asc(connectorsTable.sort_order));

	// Git provider links live in Better Auth's `account` table (service-managed, keyed by the
	// actor's user). Only the expiry and WHETHER a refresh token exists are read.
	const tokenRows = actor
		? await getServiceDb()
				.select({
					provider: account.providerId,
					expires_at: account.accessTokenExpiresAt,
					refreshable: isNotNull(account.refreshToken),
					linked_at: account.createdAt,
				})
				.from(account)
				.where(eq(account.userId, actor.userId))
		: [];

	// EVERY cloud identity — verified or not. A broken account must still reach the UI: it is the only
	// thing that can carry a Re-verify or a Remove affordance. Newest first so the primary account
	// per provider is the latest one.
	const cloudIdentityRows = actor
		? await withScope({ ownerId: actor.userId, orgId: actor.orgId }, (tx) =>
				tx
					.select({
						id: cloudIdentities.id,
						name: cloudIdentities.name,
						provider: cloudIdentities.provider,
						credentials: cloudIdentities.credentials,
						scope: cloudIdentities.scope,
						status: cloudIdentities.status,
						last_error: cloudIdentities.last_error,
						missing_permissions: cloudIdentities.missing_permissions,
						created_at: cloudIdentities.created_at,
					})
					.from(cloudIdentities)
					// Bound to the addressed org: a personal account the caller created in ANOTHER org is
					// theirs under RLS, but every write on this board acts within this org and would
					// refuse it — so it is not listed here, where no action on it could succeed.
					.where(eq(cloudIdentities.org_id, actor.orgId))
					.orderBy(desc(cloudIdentities.updated_at)),
			)
		: [];

	// Skip never-configured placeholders: a pending identity pre-created for the connect sheet is
	// not an account until a credential was submitted for it.
	const configuredCloudRows = cloudIdentityRows.filter((r) =>
		identityWasConfigured(r.provider, r.credentials),
	);

	// api_key connector credentials, keyed by connector slug. Only `is_verified` and the scope are
	// read; the credential envelope is not selected. RLS returns the member's personal creds + the
	// org's shared creds.
	const credentialRows = actor
		? await withScope({ ownerId: actor.userId, orgId: actor.orgId }, (tx) =>
				tx
					.select({
						id: connectorCredentials.id,
						slug: connectorsTable.slug,
						is_verified: connectorCredentials.is_verified,
						scope: connectorCredentials.scope,
					})
					.from(connectorCredentials)
					.innerJoin(connectorsTable, eq(connectorsTable.id, connectorCredentials.connector_id)),
			)
		: [];
	const credentialBySlug = new Map(
		credentialRows.map((c) => [c.slug, { id: c.id, verified: c.is_verified ?? false, scope: c.scope }]),
	);

	const tokens = new Set<string>(tokenRows.map((t) => t.provider));

	// What this organization already has: a configured cloud account, a stored api_key credential or
	// (for git) the viewer's own link. Such a card is always kept, offered or not.
	const alreadyConnected = (slug: string): boolean =>
		tokens.has(slug) ||
		credentialRows.some((c) => c.slug === slug) ||
		configuredCloudRows.some((ci) => ci.provider === slug);
	// Asked last, and only when its answer can change the list, so a read with nothing unlisted to
	// decide issues no extra query.
	const testOrganization =
		actor !== null && offerDependsOnTestOrganization(allConnectors, alreadyConnected)
			? await isTestOrganization(actor.orgId)
			: false;

	const catalog = allConnectors.filter((connector) => {
		if (alreadyConnected(connector.slug)) return true;
		if (connector.category === "cloud" && !isCloudOffered(connector.slug)) return false;
		return connectorOffered({ slug: connector.slug, status: connector.status, testOrganization });
	});

	// When each link was made, for the GitHub sheet's "Linked <date>". A driver that hands back
	// something other than a Date leaves the date out rather than failing the board.
	const linkedAt = new Map<string, string>(
		tokenRows.flatMap((t): [string, string][] =>
			t.linked_at instanceof Date ? [[t.provider, t.linked_at.toISOString()]] : [],
		),
	);
	const tokenHealth = new Map<string, GitTokenHealth>();
	for (const t of tokenRows) {
		if (!t.expires_at || new Date(t.expires_at) > new Date()) {
			tokenHealth.set(t.provider, "healthy");
		} else if (t.refreshable) {
			tokenHealth.set(t.provider, "expired");
		} else {
			tokenHealth.set(t.provider, "refresh_failed");
		}
	}

	/** The public identifiers a keyless account was set up with, for "Re-run setup" (identifiers only). */
	const accountSetup = (
		provider: string,
		creds: (typeof cloudIdentityRows)[number]["credentials"],
	): CloudAccountSetup | undefined => {
		const pick = (v: string | null | undefined) => v || undefined;
		switch (provider) {
			case "aws":
			case "alibaba":
				return { roleArn: pick(creds?.role_arn) };
			case "gcp":
				return { projectId: pick(creds?.project_id), projectNumber: pick(creds?.project_number) };
			case "azure":
				return {
					tenantId: pick(creds?.tenant_id),
					clientId: pick(creds?.client_id),
					subscriptionId: pick(creds?.subscription_id),
					resourceGroup: pick(creds?.resource_group),
				};
			default:
				return undefined;
		}
	};

	/** Builds the short account descriptor shown on a cloud account row. */
	const accountLabel = (creds: (typeof cloudIdentityRows)[number]["credentials"]) =>
		creds?.account_id ?? creds?.project_id ?? creds?.subscription_id ?? undefined;

	return catalog.map((connector): ConnectorWithConnection => {
		const slug = connector.slug;
		const group = groupForCategory(connector.category);

		if (connector.category === "git") {
			const connected = tokens.has(slug);
			return {
				...connector,
				group,
				connected,
				connection_details: null,
				token_health: connected ? tokenHealth.get(slug) : undefined,
				linked_at: connected ? linkedAt.get(slug) : undefined,
			};
		}

		if (connector.category === "cloud") {
			// A provider can hold several accounts — collect them all, broken ones included so each
			// can carry its own Re-verify / Remove.
			const rows = configuredCloudRows.filter((ci) => ci.provider === slug);
			if (rows.length === 0) {
				return { ...connector, group, connected: false, accounts: [], connection_details: null };
			}

			const accounts: CloudAccount[] = rows.map((ci) => ({
				identityId: ci.id,
				name: ci.name,
				label: accountLabel(ci.credentials),
				status: accountStatus(ci.status),
				missingPermissions: ci.missing_permissions ?? undefined,
				lastError: ci.last_error ?? undefined,
				needsResetup: (ci.status === "disconnected" || ci.status === "failed") && needsTrustUpgrade(ci),
				setup: accountSetup(ci.provider, ci.credentials),
				scope: ci.scope,
				createdAt: ci.created_at instanceof Date ? ci.created_at.toISOString() : undefined,
			}));

			// A `degraded` account authenticated fine — it just can't see everything we provision into.
			// It still counts as connected; the missing permissions ride along as a warning.
			const live = accounts.filter((a) => a.status === "connected" || a.status === "degraded");
			const connected = live.length > 0;
			const primary = rows.find((r) => r.id === live[0]?.identityId) ?? rows[0];
			const creds = primary.credentials;

			// Degraded outranks a clean connect (there's something to fix); a failed account only
			// headlines when NOTHING is connected, so one broken account alongside a healthy one doesn't
			// cry wolf — it surfaces on its own row in the sheet.
			const degraded = accounts.filter((a) => a.status === "degraded");
			const broken = accounts.filter((a) => a.status === "failed");
			const testing = accounts.filter((a) => a.status === "testing");
			const cloud_health: ConnectorWithConnection["cloud_health"] = degraded.length
				? "degraded"
				: connected
					? undefined
					: broken.length
						? "failed"
						: testing.length
							? "testing"
							: undefined;

			// Whichever account the card's action should act on: the thing that needs attention.
			const needsAttention = degraded[0] ?? broken[0] ?? testing[0];

			return {
				...connector,
				group,
				connected,
				scope: primary.scope,
				accounts,
				cloud_health,
				last_error: cloud_health === "failed" ? broken[0]?.lastError : undefined,
				missing_permissions: degraded.length
					? [...new Set(degraded.flatMap((a) => a.missingPermissions ?? []))]
					: undefined,
				reverify_identity_id: needsAttention?.identityId,
				// Public identifiers only (an account id, a role ARN, a project / tenant / subscription
				// id, a service account email) — what the manage sheet shows. Named one by one so a new
				// credential field never travels by default.
				connection_details: connected
					? {
							account_id: creds?.account_id ?? undefined,
							role_arn: creds?.role_arn ?? undefined,
							project_id: creds?.project_id ?? undefined,
							service_account_email: creds?.service_account_email ?? undefined,
							tenant_id: creds?.tenant_id ?? undefined,
							subscription_id: creds?.subscription_id ?? undefined,
							resource_group: creds?.resource_group ?? undefined,
							cloud_identity_id: primary.id,
						}
					: null,
			};
		}

		// api_key pluggable providers (dns/secrets/registry/observability).
		const cred = connector.auth_method === "api_key" ? credentialBySlug.get(slug) : undefined;
		if (cred) {
			return {
				...connector,
				group,
				connected: true,
				scope: cred.scope,
				credential_id: cred.id,
				connection_details: null,
				token_health: cred.verified ? "healthy" : "refresh_failed",
			};
		}

		return { ...connector, group, connected: false, connection_details: null };
	});
}

/**
 * {@link readConnectorsFor} for a server caller that resolves its actor best-effort (the mention
 * picker, the agent's read tool, the create-project setup, the architecture page): with no
 * resolvable actor it reads the catalog with nothing connected, as `getConnectorsWithStatus` did.
 */
export async function readConnectorsWithStatus(): Promise<ConnectorWithConnection[]> {
	const actor = await currentActor().catch(() => null);
	return readConnectorsFor(actor);
}

/**
 * The cloud provider slugs the current tenant has a live connection for — at least one connected or
 * degraded account. Drives the overview's provider logos (full colour when connected).
 */
export async function readConnectedCloudProviders(): Promise<string[]> {
	const connectors = await readConnectorsWithStatus();
	return connectors.filter((c) => c.category === "cloud" && c.connected).map((c) => c.slug);
}

/** What the connectors board renders, in one read. */
export interface ConnectorsBoard {
	/** The rows matching the filter, the facet counts over the UNFILTERED catalog, and its size. */
	view: ConnectorsView;
	/**
	 * The whole catalog with the actor's connection status per connector — the manage sheet, the
	 * connect sheets and the `?connect=` deep link look a connector up here whatever the filter.
	 */
	integrations: ConnectorWithConnection[];
	/** Whether the actor may add, re-verify, rename or remove connections. */
	canManage: boolean;
	/**
	 * Per slug: does this instance have what the provider's connect flow needs. `false` for a cloud
	 * this deployment does not offer.
	 */
	platformConfigured: Record<string, boolean>;
	/**
	 * The cloud slugs a new connection is accepted for on this deployment, in catalog order. A
	 * client component reads the offered set from here and never from its own list, so the page
	 * cannot show a Connect control the server would refuse.
	 */
	offeredClouds: string[];
	/**
	 * Whether a keyless (issuer-federated) connect can work on this instance, and if not, why — the
	 * connect sheet shows "not publicly reachable" for AWS, GCP and Azure instead of a doomed form
	 * (EDN-H6). A reason code only.
	 */
	keylessReadiness: KeylessReadiness;
	/**
	 * The organization's connector subject (`alethia:connector:org:<id>`). The connect sheet writes it
	 * into every keyless setup command and module, whose trust then accepts this organization only.
	 * An identifier, not a secret. `null` for an actor with no organization.
	 */
	connectorSubject: string | null;
	/**
	 * The org's GitHub App install REQUEST still waiting for an owner of the GitHub organization, or
	 * null (#8484). The GitHub connector renders it as "Waiting for an owner" (#6936). Ids and logins
	 * only; a request GitHub no longer lists, or past its expiry, is not returned.
	 */
	githubAppInstallRequest: GitHubInstallRequestView | null;
}

/** Whether `actor` may add/edit connections (clouds + api_key connectors). */
async function readCanManage(actor: Actor): Promise<boolean> {
	const [ids, conns] = await Promise.all([
		getPdp().can(actor, "manage_identities", { type: "cloud_identity" }),
		getPdp().can(actor, "manage_connectors", { type: "connector" }),
	]);
	return ids.allowed || conns.allowed;
}

/**
 * Whether this console has a GitHub App to install. A half-configured App is logged where it is
 * loaded for real (the install route); here it reads as no App, so the card offers no Install that
 * could only fail.
 */
async function githubAppConfigured(): Promise<boolean> {
	try {
		return (await loadAppCredentials()) !== null;
	} catch {
		return false;
	}
}

/** Puts the org's GitHub App state on the GitHub connector, and leaves every other connector as read. */
function withGitHubApp(integrations: ConnectorWithConnection[], githubApp: GitHubAppState): ConnectorWithConnection[] {
	return integrations.map((i) => (i.category === "git" && i.slug === "github" ? { ...i, github_app: githubApp } : i));
}

/** Puts the org's bot credentials on the GitLab and Bitbucket connectors (#9434). */
function withGitBots(
	integrations: ConnectorWithConnection[],
	bots: GitBotCredentialSummary[],
): ConnectorWithConnection[] {
	return integrations.map((i) =>
		i.category === "git" && (i.slug === "gitlab" || i.slug === "bitbucket")
			? { ...i, git_bots: bots.filter((b) => b.provider === i.slug) }
			: i,
	);
}

/** The organization's connector subject for the board, or null when the org id cannot name one. */
function boardConnectorSubject(orgId: string): string | null {
	try {
		return workloadSubjectFor(orgId);
	} catch {
		return null;
	}
}

/**
 * The connectors board's read (#6124): the catalog with live status, the manage capability and the
 * instance's per-provider availability.
 *
 * NO ROW IS CREATED BY THIS READ. The page used to pre-create a pending cloud identity per
 * unconnected provider while it rendered; the connect sheet now starts its own when it opens
 * (`startCloudConnect`, a server action).
 *
 * The one write it can make is to the org's GitHub App install request: one GitHub no longer lists as
 * pending is resolved `withdrawn` rather than shown (lib/git/github-app/install-requests.ts).
 *
 * An expired git link that can be refreshed is refreshed before the status is read, so the board
 * does not say "expired" about a link its next use renews anyway — the same refresh-on-read the
 * page did before it moved here.
 */
export async function readConnectorsBoard(
	actor: Actor,
	filter: NormalizedConnectorQuery = {},
): Promise<ConnectorsBoard> {
	const [first, canManage, githubAppInstallRequest, installations, appConfigured, gitBots] = await Promise.all([
		readConnectorsFor(actor),
		readCanManage(actor),
		readPendingInstallRequest(actor, { loadApp: loadAppCredentialsFor }),
		readLiveInstallations(actor),
		githubAppConfigured(),
		listGitBotCredentials(actor.orgId),
	]);
	let integrations = first;
	const expired = integrations.filter((i) => i.category === "git" && i.token_health === "expired");
	if (expired.length > 0) {
		await Promise.all(
			expired.map((i) => getValidProviderToken(asGitProvider(i.slug)).catch(() => null)),
		);
		integrations = await readConnectorsFor(actor);
	}
	const githubApp = deriveGitHubAppState({
		appConfigured,
		installations,
		pendingRequest: githubAppInstallRequest,
		viewerUserId: actor.userId,
	});
	integrations = withGitBots(withGitHubApp(integrations, githubApp), gitBots);
	const platformConfigured = computePlatformConfigured();
	return {
		view: buildConnectorsView(integrations, filter, platformConfigured),
		integrations,
		canManage,
		platformConfigured,
		offeredClouds: [...offeredClouds()],
		keylessReadiness: keylessReadiness(),
		connectorSubject: boardConnectorSubject(actor.orgId),
		githubAppInstallRequest,
	};
}

/** A selection on the wire: the board's normalized filter (`normalizeConnectorQuery`). */
const selection = z.array(z.string().max(100)).max(50).optional();

/** The board's input — the normalized filter query, which is also its query key (filter standard F3). */
const connectorsBoardInput = z
	.object({
		search: z.string().max(CONNECTOR_SEARCH_MAX).optional(),
		groups: selection,
		health: selection,
		vendors: selection,
	})
	.strict();

/**
 * The connectors domain's reads (ADR 0005 D1, #6124). `board` is everything the connectors page
 * shows for one normalized filter: the selection and the facet tally (over the unfiltered catalog)
 * run here, and the filter is the input — so it is the key, and two filter states never share a
 * cache entry (lib/query/README.md → "Server-side filters").
 */
export const connectorsRouter = {
	board: query
		.input(connectorsBoardInput)
		.handler(({ context, input }) => readConnectorsBoard(context.actor, input)),
	/**
	 * What the create screen's region picker needs about one cloud account: its home region (the
	 * location of the resource group an Azure connection is scoped to) and the regions its capability
	 * sync shows it cannot use. Reading it needs `view` on the cloud identity, checked by the query.
	 */
	regionAvailability: query
		.input(z.object({ identityId: z.string().uuid() }).strict())
		.handler(({ input }) => getRegionAvailability(input.identityId)),
	/**
	 * "Repositories the app can see" in the installed GitHub connector sheet (#8719): one keyset page
	 * of the org's active installations' repositories, alphabetical, each with the projects that use
	 * it. Reading it needs `view` on the org's connectors, as `alethia repo list --provider github` does.
	 */
	githubAppRepositories: query
		.input(z.object({ ...keysetTextPageInput("uuid") }).strict())
		.handler(async ({ context, input }) => {
			await authorizeRead("view", { type: "connector" });
			return queryGitHubAppRepositoriesPage(context.actor, input);
		}),
	/**
	 * One connector pairing the caller minted in this org (lib/connectors/pairing.ts): whether its
	 * setup script has delivered the ids yet, and the ids once it has. The open connect sheet reads it
	 * under the `connectors` topic, so the redeem's hint (`ou:<org>:<user>`, the minter's streams only)
	 * refetches it — no poll. RLS is the gate (org AND user): another person's or another org's pairing
	 * reads as null, exactly like an unknown id.
	 */
	pairing: query
		.input(z.object({ pairingId: z.string().uuid() }).strict())
		.handler(({ context, input }) => readPairing(context.actor, input.pairingId)),
};
