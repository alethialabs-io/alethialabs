// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { ConnectorWithConnection } from "@/app/server/actions/connectors";
import { readConnectorsWithStatus } from "@/lib/rpc/procedures/connectors";
import { asGitProvider } from "@/lib/connectors/git-providers";
import { getValidProviderToken } from "@/app/server/actions/identities";
import {
	getAwsConnectionStatus,
	initAwsIdentity,
} from "@/app/(private)/dashboard/providers/actions";
import {
	getGcpConnectionStatus,
	initGcpIdentity,
} from "@/app/(private)/dashboard/providers/gcp-actions";
import {
	getAzureConnectionStatus,
	initAzureIdentity,
} from "@/app/(private)/dashboard/providers/azure-actions";
import {
	getExtraCloudStatus,
	initExtraCloudIdentity,
} from "@/app/(private)/dashboard/providers/extra-cloud-actions";
import { currentActor } from "@/lib/authz/guard";
import { offeredClouds } from "@/lib/cloud-providers/availability";
import {
	CONNECTABLE_CLOUDS,
	type ConnectableCloudSlug,
} from "@/lib/cloud-providers/generated/catalog";
import { getPdp } from "@/lib/authz";
import { getAuthConfig } from "@/lib/config/auth";
import { oidcIssuerConfigured } from "@/lib/oidc/issuer";
import type { GitProvider as PublicGitProvider } from "@/lib/db/schema";

/** The connect-flow setup bundle shared by the connectors board and the create-project form. */
export interface CloudConnectSetup {
	canManage: boolean;
	integrations: ConnectorWithConnection[];
	awsSetup: { identityId: string } | null;
	gcpSetup: { identityId: string } | null;
	azureSetup: { identityId: string } | null;
	extraSetup: Record<string, { identityId: string; externalId?: string }>;
	/**
	 * Whether THIS instance is configured to support a provider's connect flow (keyed by connector
	 * slug). Managed clouds (aws/gcp/azure/alibaba) federate into the customer's role off Alethia's OIDC
	 * issuer — without the issuer configured a connect can only ever fail (Azure needs no platform app id — it
	 * authenticates as the customer's own UAMI, parity with AWS/GCP/Alibaba). Git providers
	 * (github/gitlab/bitbucket) need an OAuth app registered in Better Auth — without its
	 * client id/secret `linkSocial` rejects. In both cases the UI says "not enabled on this
	 * instance" up-front instead of offering a doomed Connect. Token clouds
	 * (hetzner/digitalocean/civo) need nothing from the platform.
	 *
	 * A cloud this deployment does not offer is `false` whatever the platform has: the server
	 * refuses a new connection for it, so a Connect control for it could only fail.
	 *
	 * A keyless cloud whose issuer key IS set but whose app URL no cloud can reach (not HTTPS, or a
	 * private/local host) stays `true` here on purpose: the board keeps its Connect, and the connect
	 * sheet reads the board's `keylessReadiness` (`lib/oidc/keyless-readiness.ts`) and says "this
	 * instance is not publicly reachable" with the reason and the way forward (EDN-H6).
	 */
	platformConfigured: Record<string, boolean>;
}

/**
 * Per-provider connect-availability on this instance — mirrors what each session/health probe reads
 * (clouds) and what Better Auth has registered (git OAuth apps). Slugs absent from the map default to
 * available at the call site.
 *
 * Every cloud entry is also gated on the cloud being offered by this deployment
 * (`offeredClouds`), so the answer for a cloud that is not offered is `false`.
 */
export function computePlatformConfigured(): Record<string, boolean> {
	const gitProviders = getAuthConfig().providers;
	const offered = offeredClouds();
	const clouds: Record<ConnectableCloudSlug, boolean> = {
		// AWS is keyless via DIRECT OIDC: the customer's IAM role trusts the Alethia issuer (an IAM OIDC
		// provider), so the console/runner federate straight in via AssumeRoleWithWebIdentity — no platform
		// AWS account, no ExternalId. Available whenever the issuer is configured.
		aws: oidcIssuerConfigured(),
		// Azure is keyless + customer-side: the customer's managed identity (its client id stored per
		// connection) authenticates via a minted OIDC assertion from the issuer — no client secret, no
		// platform Entra app. Available whenever the issuer is configured (parity with AWS/GCP/Alibaba).
		azure: oidcIssuerConfigured(),
		// Alibaba is keyless + account-free: the console assumes the customer RAM role via
		// AssumeRoleWithOIDC with a minted assertion — no Alibaba account / platform AccessKey.
		// Available whenever the issuer is configured.
		alibaba: oidcIssuerConfigured(),
		// GCP is keyless via DIRECT OIDC: the customer's Workload Identity pool trusts the Alethia issuer
		// directly (an OIDC provider), so the console/runner federate with a minted assertion — no AWS hop.
		// Available whenever the issuer is configured. (The legacy AWS-hub GCP path is retired.)
		gcp: oidcIssuerConfigured(),
		// Token clouds need no platform credentials — the customer's own API token is used.
		hetzner: true,
		digitalocean: true,
		civo: true,
		// OVHcloud cannot be connected yet: the console has no save path for its service account.
		ovh: false,
	};
	for (const slug of CONNECTABLE_CLOUDS) {
		clouds[slug] = clouds[slug] && offered.includes(slug);
	}
	return {
		...clouds,
		// Git providers are connectable only when their OAuth app is registered (client id + secret
		// present). Otherwise `authClient.linkSocial` rejects → the tile would toast "Failed to
		// connect". google is login-only (not a connector), so it's intentionally omitted.
		github: !!gitProviders.github,
		gitlab: !!gitProviders.gitlab,
		bitbucket: !!gitProviders.bitbucket,
	};
}

/** A cloud other than the three whose pending identity has a setup field of its own. */
type ExtraCloud = Exclude<ConnectableCloudSlug, "aws" | "gcp" | "azure">;

/** Narrows a cloud slug to one of the extra clouds. */
function isExtraCloud(slug: ConnectableCloudSlug): slug is ExtraCloud {
	return slug !== "aws" && slug !== "gcp" && slug !== "azure";
}

/** The offered clouds whose pending identity is carried in `extraSetup`, in catalog order. */
function offeredExtraClouds(): ExtraCloud[] {
	return offeredClouds().filter(isExtraCloud);
}

/** Whether the actor may add/edit connections (clouds + api_key connectors). */
async function resolveCanManage(): Promise<boolean> {
	try {
		const actor = await currentActor();
		const [ids, conns] = await Promise.all([
			getPdp().can(actor, "manage_identities", { type: "cloud_identity" }),
			getPdp().can(actor, "manage_connectors", { type: "connector" }),
		]);
		return ids.allowed || conns.allowed;
	} catch {
		return false;
	}
}

/**
 * Resolves the cloud connect-flow setup once, server-side: the connector catalog with live
 * connection status (git tokens auto-refreshed), and — for members who can manage connections —
 * a pending cloud identity per not-yet-connected provider so the connect sheets bind instantly.
 * Shared by the connectors board and the create-project cloud picker so both stay in lockstep.
 */
export async function getCloudConnectSetup(): Promise<CloudConnectSetup> {
	const [initialIntegrations, awsStatus, gcpStatus, azureStatus, canManage] =
		await Promise.all([
			readConnectorsWithStatus(),
			getAwsConnectionStatus(),
			getGcpConnectionStatus(),
			getAzureConnectionStatus(),
			resolveCanManage(),
		]);
	let integrations = initialIntegrations;

	// Attempt auto-refresh for expired git tokens, then re-read to reflect updated health.
	const expiredGitIntegrations = integrations.filter(
		(i) => i.category === "git" && i.token_health === "expired",
	);
	if (expiredGitIntegrations.length > 0) {
		await Promise.all(
			expiredGitIntegrations.map((i) =>
				getValidProviderToken(asGitProvider(i.slug)).catch(() => null),
			),
		);
		integrations = await readConnectorsWithStatus();
	}

	// Pending-identity init is a manage action — only do it for members who can add connections.
	// Viewers get a read-only board (the setup is null for them).
	let awsSetup: { identityId: string } | null = null;
	let gcpSetup: { identityId: string } | null = null;
	let azureSetup: { identityId: string } | null = null;
	const extraSetup: Record<string, { identityId: string; externalId?: string }> = {};

	if (canManage) {
		if (!awsStatus.connected) {
			try {
				awsSetup = await initAwsIdentity();
			} catch {}
		}
		if (!gcpStatus.connected) {
			try {
				gcpSetup = await initGcpIdentity();
			} catch {}
		}
		if (!azureStatus.connected) {
			try {
				azureSetup = await initAzureIdentity();
			} catch {}
		}

		// Initialise pending identities for the extra clouds (so the connect sheet has an
		// identityId to bind to). Only for clouds this deployment offers, and not yet connected.
		await Promise.all(
			offeredExtraClouds().map(async (slug) => {
				try {
					const status = await getExtraCloudStatus(slug);
					if (status.connected) return;
					const init = await initExtraCloudIdentity(slug);
					extraSetup[slug] = {
						identityId: init.identityId,
						externalId: init.externalId,
					};
				} catch {}
			}),
		);
	}

	return {
		canManage,
		integrations,
		awsSetup,
		gcpSetup,
		azureSetup,
		extraSetup,
		platformConfigured: computePlatformConfigured(),
	};
}
