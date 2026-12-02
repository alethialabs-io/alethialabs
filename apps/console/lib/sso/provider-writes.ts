// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE ONE WRITE PATH for an organization's identity providers (#8317). The console's provider sheet
// (app/server/actions/sso.ts) and the CLI's `alethia sso create|update|delete`
// (app/api/cli/sso/**) both call these, so the two surfaces cannot drift.
//
// They used to reach @better-auth/sso's own endpoints, which sit behind the plugin's session
// middleware: a CLI token cannot call them, and inventing a session for one would be a second,
// stranger door. By the maintainer's ruling of 2026-12-01 the write is ours: the enterprise
// module's SSO port (ee/src/sso-ports/provider-writes.ts) repeats the plugin's checks and writes the
// rows, and the auth route answers the three plugin endpoints 410.
//
// What the CALLER does first, and these do not: the PDP check (`member:manage_members`, through
// `authorizeQuiet` in the server action and `authorizeCli` in the CLI route). These add, behind it:
//
//   1. the caller holds an ACTIVE membership in the org whose role is owner or admin — the
//      plugin's own `hasOrgAdminRole`, read the same way (comma-separated, trimmed), with the
//      `active` half the auth route's member guard added for the plugin's endpoints (#5484). A
//      custom grant of `manage_members` does not make someone an admin here, as it did not there;
//   2. the enterprise port is installed. The community build has none, and every write answers the
//      upsell the console has always shown;
//   3. edit/delete: the provider row belongs to the caller's org — another org's id is answered
//      exactly as an unknown one is.
//
// The port then decides the `sso` entitlement, the provider caps and the configuration's rules.
// After a write these record it (activity log + `authz.sso.*` alert), for both surfaces alike.

import type {
	PortRefusal,
	SsoAttributeMapping,
	SsoPort,
	SsoRegistered,
	SsoStoredProvider,
	SsoUpdateInput,
	SsoWriteContext,
} from "@alethia/enterprise-api";
import { and, eq } from "drizzle-orm";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { auth } from "@/lib/auth";
import { recordActivity } from "@/lib/authz/activity";
import { activeMembershipRole } from "@/lib/authz/team-membership";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { ssoProvider } from "@/lib/db/schema";
import { getSsoPort } from "@/lib/enterprise";
import { discoverOidcProvider } from "@/lib/sso/oidc-discovery";

/** The refusal an organization without single sign-on is given, and the one with no port at all. */
export const SSO_UPSELL = "Single Sign-On requires an Enterprise plan.";

/** The refusal for a caller who is not an active owner or admin of the organization. */
export const SSO_ADMIN_REQUIRED = "Only an active organization owner or admin can manage identity providers.";

/** The refusal for a provider id that is not the caller's organization's. */
export const SSO_PROVIDER_NOT_FOUND = "Provider not found";

/**
 * Why a provider write was refused. `forbidden` is the caller's membership; `not-entitled` the plan
 * (or no enterprise module); `not-found` a provider that is not the org's; `invalid` a configuration
 * the identity provider's rules reject; `conflict` a duplicate, a limit, or an identity change
 * linked accounts forbid. Each message is written for a person and safe to show verbatim.
 */
export interface SsoWriteRefusal {
	kind: "forbidden" | "not-entitled" | "not-found" | "invalid" | "conflict";
	message: string;
}

/** What a provider write answers: its result, or the refusal that stopped it before any write. */
export type SsoWriteOutcome<T> = { ok: true; value: T } | { ok: false; refusal: SsoWriteRefusal };

/** A protocol's settings as either surface collects them. */
export type SsoDraftSettings =
	| { type: "oidc"; clientId: string; clientSecret: string; mapping?: SsoAttributeMapping }
	| {
			type: "saml";
			entryPoint: string;
			cert: string;
			/** The IdP's entity id. Left out, it is the issuer — the console's form asks for one value. */
			idpEntityId?: string;
			mapping?: SsoAttributeMapping;
	  };

/** A new provider for the caller's organization. */
export interface SsoProviderDraft {
	providerId: string;
	issuer: string;
	domain: string;
	settings: SsoDraftSettings;
}

/**
 * An edit of a provider: every member left out keeps its stored value. `mapping` applies to whichever
 * protocol the provider speaks, for a caller that does not know which; a section of the other
 * protocol is refused by the port.
 */
export interface SsoProviderEdit {
	domain?: string;
	issuer?: string;
	mapping?: SsoAttributeMapping;
	oidc?: { clientId?: string; clientSecret?: string; mapping?: SsoAttributeMapping };
	saml?: { entryPoint?: string; cert?: string; idpEntityId?: string; mapping?: SsoAttributeMapping };
}

/** A provider row of the caller's org, as the edit and delete paths address it. */
interface OwnedProvider {
	id: string;
	providerId: string;
	domain: string;
	/** Which protocol the provider speaks, read from which config it stores. */
	type: "oidc" | "saml";
}

/** Whether a stored membership role is the plugin's org admin: any comma-separated part, trimmed, is owner or admin. */
export function isOrgAdminRole(storedRole: string): boolean {
	return storedRole.split(",").some((part) => {
		const role = part.trim();
		return role === "owner" || role === "admin";
	});
}

/** The refusal for a caller who may not manage the org's identity providers, or null when they may. */
async function callerRefusal(actor: Actor): Promise<SsoWriteRefusal | null> {
	const role = await activeMembershipRole(actor.userId, actor.orgId);
	if (role === null || !isOrgAdminRole(role)) return { kind: "forbidden", message: SSO_ADMIN_REQUIRED };
	return null;
}

/** The port, or the upsell when no enterprise module provides one. */
function portOrRefusal(): { port: SsoPort } | { refusal: SsoWriteRefusal } {
	const port = getSsoPort();
	return port ? { port } : { refusal: { kind: "not-entitled", message: SSO_UPSELL } };
}

/** The shape of a row id; anything else names no provider and is never sent to the database. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The provider with row id `id` in the actor's org, or null. */
async function ownedProvider(actor: Actor, id: string): Promise<OwnedProvider | null> {
	if (!UUID.test(id)) return null;
	const [row] = await getServiceDb()
		.select({
			id: ssoProvider.id,
			providerId: ssoProvider.providerId,
			domain: ssoProvider.domain,
			oidcConfig: ssoProvider.oidcConfig,
		})
		.from(ssoProvider)
		.where(and(eq(ssoProvider.id, id), eq(ssoProvider.organizationId, actor.orgId)))
		.limit(1);
	if (!row) return null;
	return { id: row.id, providerId: row.providerId, domain: row.domain, type: row.oidcConfig ? "oidc" : "saml" };
}

/** A port refusal in this module's terms. */
function fromPort(refusal: PortRefusal): SsoWriteRefusal {
	return { kind: refusal.reason, message: refusal.message };
}

/**
 * The parts of the authentication server the port repeats the checks of, read from the live
 * better-auth context: the provider ids its other sign-in methods use and its own verification-value
 * store — plus OIDC discovery through this server's outbound guard (./oidc-discovery.ts), which
 * reads the provider's own issuer and never widens the server's trusted origins (#8362).
 */
async function writeContext(actor: Actor): Promise<SsoWriteContext> {
	const ctx = await auth.$context;
	const reserved = new Set<string>([
		...Object.keys(ctx.options.socialProviders ?? {}),
		...ctx.socialProviders.map((provider) => provider.id),
		...ctx.trustedProviders,
	]);
	return {
		actorUserId: actor.userId,
		discoverOidc: discoverOidcProvider,
		reservedProviderIds: [...reserved],
		storeVerificationValue: async (value) => {
			// better-auth 1.7.29 types this as `Verification | null`: null means a
			// `verification.create.before` hook kept the value from being stored. The port's contract
			// is "stored, or rejected", so a token nothing stored must never be handed out as valid.
			const stored = await ctx.internalAdapter.createVerificationValue(value);
			if (stored === null) {
				throw new Error(`The verification value ${value.identifier} was not stored.`);
			}
		},
	};
}

/** Records a provider write in the activity log and raises its `authz.sso.*` alert. */
function recordWrite(
	actor: Actor,
	write: "register" | "edit" | "delete",
	provider: { id: string; providerId: string },
): void {
	const alert = {
		register: { key: "authz.sso.edit", title: "SSO provider registered", action: "create", activity: "create" },
		edit: { key: "authz.sso.edit", title: "SSO provider updated", action: "edit", activity: "edit" },
		delete: { key: "authz.sso.delete", title: "SSO provider removed", action: "delete", activity: "destroy" },
	}[write];
	emitAlertEventSafe(actor.orgId, alert.key, {
		title: `${alert.title}: ${provider.providerId}`,
		severity: "warning",
		actor_id: actor.userId,
		action: alert.action,
		resource_type: "sso_provider",
		resource_id: provider.id,
	});
	recordActivity(actor, alert.activity, { type: "sso_provider", id: provider.id });
}

/**
 * Registers a new identity provider for the actor's organization, after the caller's PDP check.
 *
 * @param actor the caller, already through the PDP
 * @param draft the provider to register
 */
export async function registerSsoProviderAs(
	actor: Actor,
	draft: SsoProviderDraft,
): Promise<SsoWriteOutcome<SsoRegistered>> {
	const denied = await callerRefusal(actor);
	if (denied) return { ok: false, refusal: denied };
	const found = portOrRefusal();
	if ("refusal" in found) return { ok: false, refusal: found.refusal };

	const settings =
		draft.settings.type === "oidc"
			? draft.settings
			: { ...draft.settings, idpEntityId: draft.settings.idpEntityId ?? draft.issuer };
	const result = await found.port.register(
		{ organizationId: actor.orgId, providerId: draft.providerId, issuer: draft.issuer, domain: draft.domain, settings },
		await writeContext(actor),
	);
	if (!result.ok) return { ok: false, refusal: fromPort(result.refusal) };
	recordWrite(actor, "register", result.value.provider);
	return { ok: true, value: result.value };
}

/**
 * Merges an edit into the provider with row id `id` of the actor's organization, after the caller's
 * PDP check.
 *
 * @param actor the caller, already through the PDP
 * @param id the provider's row id
 * @param edit the fields to change
 */
export async function updateSsoProviderAs(
	actor: Actor,
	id: string,
	edit: SsoProviderEdit,
): Promise<SsoWriteOutcome<SsoStoredProvider>> {
	const denied = await callerRefusal(actor);
	if (denied) return { ok: false, refusal: denied };
	const found = portOrRefusal();
	if ("refusal" in found) return { ok: false, refusal: found.refusal };
	const row = await ownedProvider(actor, id);
	if (!row) return { ok: false, refusal: { kind: "not-found", message: SSO_PROVIDER_NOT_FOUND } };

	const { mapping, ...rest } = edit;
	const input: SsoUpdateInput = { providerId: row.providerId, organizationId: actor.orgId, ...rest };
	if (mapping && row.type === "oidc") input.oidc = { ...input.oidc, mapping };
	if (mapping && row.type === "saml") input.saml = { ...input.saml, mapping };
	const result = await found.port.update(input, await writeContext(actor));
	if (!result.ok) return { ok: false, refusal: fromPort(result.refusal) };
	recordWrite(actor, "edit", row);
	return { ok: true, value: result.value };
}

/**
 * Removes the provider with row id `id` of the actor's organization, and the sign-in accounts linked
 * through it, after the caller's PDP check.
 *
 * @param actor the caller, already through the PDP
 * @param id the provider's row id
 */
export async function deleteSsoProviderAs(
	actor: Actor,
	id: string,
): Promise<SsoWriteOutcome<{ id: string; providerId: string; domain: string }>> {
	const denied = await callerRefusal(actor);
	if (denied) return { ok: false, refusal: denied };
	const found = portOrRefusal();
	if ("refusal" in found) return { ok: false, refusal: found.refusal };
	const row = await ownedProvider(actor, id);
	if (!row) return { ok: false, refusal: { kind: "not-found", message: SSO_PROVIDER_NOT_FOUND } };

	const result = await found.port.delete({ providerId: row.providerId, organizationId: actor.orgId });
	if (!result.ok) return { ok: false, refusal: fromPort(result.refusal) };
	recordWrite(actor, "delete", row);
	return { ok: true, value: { id: row.id, providerId: row.providerId, domain: row.domain } };
}
