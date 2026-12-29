"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { authorize } from "@/lib/authz/guard";
import { getServiceDb, withScope } from "@/lib/db";
import {
	type Connector,
	connectorCredentials,
	connectors as connectorsTable,
} from "@/lib/db/schema";
import type { CredentialScope } from "@/lib/db/schema/enums";
import { encryptSecret } from "@/lib/crypto/secrets";
import { offeredClouds } from "@/lib/cloud-providers/availability";
import { connectorCloudOffered } from "@/lib/connectors/cloud-dependence";
import { assertConnectorOffered, ConnectorNotOfferedError } from "@/lib/connectors/listing";
import { isTestOrganization } from "@/lib/test-org/is-test-org";
import { getConnectorProviderBySlug } from "@/lib/connectors/registry.generated";
import { verifyConnectorCredential as pingConnector } from "@/lib/connectors/verify";
import type { ConnectorCredentials } from "@/types/jsonb.types";
import type { GitHubAppState } from "@/lib/git/github-app/connector-state";
import type { GitBotCredentialSummary } from "@/lib/git/bot-token/store";
import type { ConnectionAdded } from "@/components/connectors/connections";

export type ConnectorCategory = Connector["category"];
export type ConnectorAuthMethod = Connector["auth_method"];
export type ConnectorStatus = Connector["status"];

export type ConnectorConnectionDetails = {
	username?: string;
	avatar_url?: string;
	identity_id?: string;
	account_id?: string;
	role_arn?: string;
	project_id?: string;
	service_account_email?: string;
	tenant_id?: string;
	subscription_id?: string;
	resource_group?: string;
	cloud_identity_id?: string;
};

export type GitTokenHealth = "healthy" | "expired" | "refresh_failed";

/**
 * The presentation groups the connectors page renders. Each maps 1:1 to a connector category so the
 * page reflects what a connector actually IS (a credential to an external system we act through), with
 * no `apps` catch-all lumping git/observability/dns together. (`chart_repos` is the `helm_registry`
 * category — private OCI/HTTPS chart-repo credentials.)
 */
export type ConnectorGroup =
	| "clouds"
	| "source"
	| "registries"
	| "chart_repos"
	| "secrets"
	| "observability"
	| "dns";

/** The health of one cloud account, mirroring `cloud_identities.status`. */
export type CloudAccountStatus = "connected" | "degraded" | "testing" | "failed";

/**
 * One configured cloud account (a cloud_identity row a credential was actually submitted for —
 * verified or not). Broken accounts are included deliberately: an unverified identity used to be
 * invisible here, which left it with no disconnect affordance anywhere in the UI and no way to
 * remove a connection whose credentials were wrong.
 */
export type CloudAccount = {
	identityId: string;
	name: string;
	/** Short descriptor — account id / project / subscription. */
	label?: string;
	status: CloudAccountStatus;
	/** Provisioning permissions the probe found MISSING (what makes an account `degraded`). */
	missingPermissions?: string[];
	/** Why verification failed (set when `status === "failed"`). */
	lastError?: string;
	/**
	 * True when this keyless account's trust still names the earlier shared subject and it is not
	 * verifying (`needsTrustUpgrade`): its row offers "Re-run setup" as the primary action.
	 */
	needsResetup?: boolean;
	/**
	 * The public identifiers the account was set up with, so "Re-run setup" opens the connect sheet
	 * filled in for THIS account. Identifiers only — never a token or a sealed credential.
	 */
	setup?: CloudAccountSetup;
	/** Who connected this account and when (the connections list's Added column). */
	added?: ConnectionAdded;
	/** Who the account is shared with: the organization, or only the person who connected it. */
	scope?: CredentialScope;
	/** When the account was connected (ISO 8601). */
	createdAt?: string;
	/** When Alethia last verified the account (`last_tested_at`), whether that passed or failed. */
	testedAt?: string;
	/**
	 * When a verification of the account last PASSED (`last_passed_at`, ISO 8601). Undefined when none
	 * is on record. Unlike `testedAt`, a failing or degraded check never moves it.
	 */
	passedAt?: string;
};

/** The connect-form values a keyless account was set up with (see `CloudAccount.setup`). */
export type CloudAccountSetup = {
	roleArn?: string;
	projectId?: string;
	projectNumber?: string;
	tenantId?: string;
	clientId?: string;
	subscriptionId?: string;
	resourceGroup?: string;
};

export type ConnectorWithConnection = Connector & {
	connected: boolean;
	connection_details: ConnectorConnectionDetails | null;
	token_health?: GitTokenHealth;
	/** When the viewer linked their own account to this git provider (ISO). Undefined when not linked. */
	linked_at?: string;
	/**
	 * GitHub only: the org's Alethia GitHub App state (lib/git/github-app/connector-state.ts) — the
	 * org's half of the one GitHub connector, beside the viewer's own OAuth link (GIT-G3, #6936).
	 */
	github_app?: GitHubAppState;
	/**
	 * GitLab and Bitbucket only: the org's bot credentials, from which ArgoCD's read tokens are minted
	 * and renewed in-cluster (#9434). Never the secret.
	 */
	git_bots?: GitBotCredentialSummary[];
	/** Visibility of the backing credential (cloud / api_key). Undefined for git. */
	scope?: CredentialScope;
	/** The connector_credential row id for a connected api_key connector — the
	 *  classifiable `connector_credential` resource. Undefined for cloud/git. */
	credential_id?: string;
	/** The presentation group (clouds / source / registries / secrets / observability / dns). */
	group: ConnectorGroup;
	/** Configured accounts for cloud connectors — a provider can hold several, and a broken one is
	 *  listed too (with its status) so it can be re-verified or removed. */
	accounts?: CloudAccount[];
	/**
	 * The connector-level rollup shown on the card/row. `degraded` means at least one account
	 * authenticated but is missing provisioning permissions — it is NOT a synonym for disconnected,
	 * so the connector still reads as connected.
	 */
	cloud_health?: "testing" | "failed" | "degraded";
	/** The last verification error (set when `cloud_health === "failed"`). */
	last_error?: string;
	/** Provisioning permissions missing across the connector's accounts (drives `degraded`). */
	missing_permissions?: string[];
	/** The cloud identity to re-verify (for a failed/testing/degraded cloud connector). */
	reverify_identity_id?: string;
	/** Who stored a connected api_key credential and when (the connections list's Added column). */
	added?: ConnectionAdded;
};

/** What saving an api_key credential tells the connect form. */
export interface ConnectorCredentialSaved {
	/** Whether the provider accepted the credential when it was pinged. */
	verified: boolean;
	/** The provider's own words when it did not (or a note when it did). */
	message?: string;
}

/** The catalog row id for `slug`, or a `not-found` refusal. */
async function catalogConnectorId(slug: string): Promise<string> {
	const [connector] = await getServiceDb()
		.select({ id: connectorsTable.id })
		.from(connectorsTable)
		.where(eq(connectorsTable.slug, slug))
		.limit(1);
	if (!connector) throw new ActionRefusal("not-found", `Connector not in catalog: ${slug}`);
	return connector.id;
}

/**
 * Refuses, with a `conflict`, a connector that signs in with the cluster's own identity on a cloud
 * this deployment does not offer (#6964): no cluster it could run from can be created. The rule is
 * `connectorCloudOffered`, the one the Connectors board lists by, read here over the stored catalog
 * and the server's offered set (the operator setting that re-enables a hidden cloud included).
 */
async function refuseConnectorOnHiddenCloud(slug: string, name: string): Promise<void> {
	const catalog = await getServiceDb()
		.select({
			slug: connectorsTable.slug,
			category: connectorsTable.category,
			auth_method: connectorsTable.auth_method,
		})
		.from(connectorsTable);
	const connector = catalog.find((row) => row.slug === slug);
	if (connector && !connectorCloudOffered(connector, catalog, offeredClouds())) {
		throw new ActionRefusal(
			"conflict",
			`${name} runs with the identity of a cluster on a cloud that is not available in this release, so it cannot be connected.`,
		);
	}
}

/**
 * Refuses, with a `conflict`, a NEW connection to a connector that is not offered to this
 * organization (lib/connectors/listing.ts) — one the catalog does not list, or a `coming_soon` stub —
 * by the same rule the board lists by. Re-saving a credential the organization already has is
 * managing it and is allowed; so is any active connector for a test organization. Only a connector
 * that is not offered costs a query.
 */
async function refuseConnectorNotOffered(
	actor: { userId: string; orgId: string },
	connectorId: string,
	provider: { slug: string; name: string; status: "active" | "coming_soon" },
): Promise<void> {
	try {
		await assertConnectorOffered({
			slug: provider.slug,
			name: provider.name,
			status: provider.status,
			alreadyConnected: async () => {
				const rows = await withScope({ ownerId: actor.userId, orgId: actor.orgId }, (tx) =>
					tx
						.select({ id: connectorCredentials.id })
						.from(connectorCredentials)
						.where(eq(connectorCredentials.connector_id, connectorId))
						.limit(1),
				);
				return rows.length > 0;
			},
			testOrganization: () => isTestOrganization(actor.orgId),
		});
	} catch (err) {
		if (err instanceof ConnectorNotOfferedError) throw new ActionRefusal("conflict", err.message);
		throw err;
	}
}

/**
 * The api_key connect form's input: the connector and its fields. Each field the provider's
 * registry entry marks required must be filled — reported per field (`fields.<key>`), so the form
 * shows it under the input.
 */
const saveCredentialInput = z
	.object({ slug: z.string().min(1), fields: z.record(z.string(), z.string()) })
	.superRefine(({ slug, fields }, ctx) => {
		const provider = getConnectorProviderBySlug(slug);
		if (!provider) {
			ctx.addIssue({ code: "custom", path: ["slug"], message: `Unknown connector: ${slug}` });
			return;
		}
		for (const f of provider.credentialFields) {
			if (f.required && !fields[f.key]?.trim()) {
				ctx.addIssue({ code: "custom", path: ["fields", f.key], message: `${f.label} is required.` });
			}
		}
	});

const saveConnectorCredentialInput = saveCredentialInput;

/**
 * Splits submitted fields into non-secret (plaintext) + secret (encrypted) groups per the provider's
 * registry credential project, builds the stored envelope, pings the provider to verify, and upserts
 * the connector_credentials row. An unverified credential is still saved — `verified: false` says so.
 */
export async function saveConnectorCredential(
	raw: z.input<typeof saveConnectorCredentialInput>,
): Promise<ActionResult<ConnectorCredentialSaved>> {
	return defineAction({ input: saveConnectorCredentialInput, run: ({ input }) => runSaveConnectorCredential(input) })(raw);
}

/** The body of {@link saveConnectorCredential}, on already-validated input. */
async function runSaveConnectorCredential(input: z.output<typeof saveConnectorCredentialInput>): Promise<ConnectorCredentialSaved> {
	const actor = await authorize("manage_connectors", { type: "connector" });
	const provider = getConnectorProviderBySlug(input.slug);
	if (!provider) throw new ActionRefusal("not-found", `Unknown connector: ${input.slug}`);
	const connectorId = await catalogConnectorId(input.slug);
	await refuseConnectorOnHiddenCloud(input.slug, provider.name);
	await refuseConnectorNotOffered(actor, connectorId, provider);

	// Partition into non-secret (stored plaintext) and secret (AEAD-encrypted).
	const plain: Record<string, string> = {};
	const secret: Record<string, string> = {};
	for (const f of provider.credentialFields) {
		const value = input.fields[f.key];
		if (value === undefined || value === "") continue;
		if (f.secret) secret[f.key] = value;
		else plain[f.key] = value;
	}

	// Verify against the live provider with the full field set.
	const verdict = await pingConnector(input.slug, input.fields);

	const credentials: ConnectorCredentials = {
		fields: plain,
		secret: Object.keys(secret).length ? encryptSecret(secret) : null,
	};

	// Connectors are org-scoped: a saved credential is shared with the whole org (subject to the
	// manage_connectors permission, enforced above). The conflict target is the org partial-unique
	// index, so the targetWhere mirrors its predicate.
	await withScope({ ownerId: actor.userId, orgId: actor.orgId }, (tx) =>
		tx
			.insert(connectorCredentials)
			.values({
				user_id: actor.userId,
				org_id: actor.orgId,
				connector_id: connectorId,
				scope: "org",
				credentials,
				is_verified: verdict.ok,
			})
			.onConflictDoUpdate({
				target: [connectorCredentials.org_id, connectorCredentials.connector_id],
				targetWhere: sql`scope = 'org'`,
				set: { credentials, is_verified: verdict.ok, updated_at: new Date() },
			}),
	);

	return { verified: verdict.ok, message: verdict.message };
}

const deleteConnectorCredentialInput = z.object({ slug: z.string().min(1) });

/** Removes the stored api_key credential for a connector. */
export async function deleteConnectorCredential(
	raw: z.input<typeof deleteConnectorCredentialInput>,
): Promise<ActionResult<{ slug: string }>> {
	return defineAction({ input: deleteConnectorCredentialInput, run: ({ input }) => runDeleteConnectorCredential(input) })(raw);
}

/** The body of {@link deleteConnectorCredential}, on already-validated input. */
async function runDeleteConnectorCredential(input: z.output<typeof deleteConnectorCredentialInput>): Promise<{ slug: string }> {
	const actor = await authorize("manage_connectors", { type: "connector" });
	const connectorId = await catalogConnectorId(input.slug);
	// Tenancy is enforced by withScope + RLS (scoped_all); filter by the resource key only — an
	// explicit org_id predicate is redundant and trips check:authz-scope.
	await withScope({ ownerId: actor.userId, orgId: actor.orgId }, (tx) =>
		tx.delete(connectorCredentials).where(eq(connectorCredentials.connector_id, connectorId)),
	);
	return { slug: input.slug };
}
