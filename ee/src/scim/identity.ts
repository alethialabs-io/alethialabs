// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Which Alethia user an incoming SCIM User is (the plugin's `identity.resolveUser`), and whether the
// organization may be provisioned into at all.
//
// The rules (editions identity spec Q16, Q20, §9.4 F2):
//
//   * a user is created or linked ONLY when the primary address is in one of the organization's
//     VERIFIED single sign-on domains. Any other address is refused, so an identity provider can
//     never take over an account on a domain the organization has not proved it controls;
//   * linking is explicit and limited to that case: an existing Alethia user whose address is that
//     verified-domain address is linked with profile `preserve`, so the plugin never rewrites their
//     email or name. Otherwise a new user is created;
//   * a new identity is not provisioned for an organization without the `scim` entitlement. SCIM
//     keeps DEprovisioning after a lapse (Q20), which never reaches this function: deactivation and
//     deletion are updates of an identity that already exists.

import { sql } from "drizzle-orm";
import { scimRefusal } from "./config";
import { type ScimQueryRunner, str } from "./rows";

/** The resolution the plugin asks for: create a user, or link an existing one. */
export type ScimIdentityResolution =
	| { action: "create" }
	| { action: "link"; userId: string; profile: "manage" | "preserve" };

/** The domain of an email address, lower-cased; null when it is not one. */
export function emailDomain(email: string): string | null {
	const at = email.lastIndexOf("@");
	if (at <= 0 || at === email.length - 1) return null;
	return email.slice(at + 1).trim().toLowerCase();
}

/** The domains one `sso_provider.domain` value names (the SSO plugin accepts a comma-separated list). */
export function providerDomains(value: string): string[] {
	return value
		.split(",")
		.map((domain) => domain.trim().toLowerCase())
		.filter((domain) => domain !== "");
}

/** The organization's verified single sign-on domains. */
export async function verifiedSsoDomains(db: ScimQueryRunner, organizationId: string): Promise<Set<string>> {
	const rows = await db.execute(sql`
		select domain from sso_provider
		where organization_id = ${organizationId}::uuid and domain_verified
	`);
	const domains = new Set<string>();
	for (const row of rows) {
		for (const domain of providerDomains(str(row, "domain", "verified sso domains"))) domains.add(domain);
	}
	return domains;
}

/** The id of the Alethia user whose address is `email` (compared without case), or null. */
async function userIdByEmail(db: ScimQueryRunner, email: string): Promise<string | null> {
	const rows = await db.execute(sql`
		select id::text as id from "user" where lower(email) = ${email.toLowerCase()} limit 1
	`);
	const row: unknown = rows[0];
	return row === undefined ? null : str(row, "id", "user by email");
}

/** What deciding an incoming identity needs. */
export interface ScimIdentityDeps {
	db: ScimQueryRunner;
	/** Whether the organization holds the `scim` entitlement now. */
	scimEntitled: (organizationId: string) => Promise<boolean>;
}

/**
 * Decides an incoming SCIM User: refused unless the organization is entitled and the address is in
 * one of its verified domains; linked (profile preserved) to the existing user with that address;
 * otherwise created. The refusals are SCIM errors whose `detail` the identity provider shows.
 *
 * @param deps the database and the entitlement question
 * @param organizationId the connection's provisioning domain, which is always the organization id
 * @param primaryEmail the User's primary address, as the plugin canonicalised it
 */
export async function resolveScimIdentity(
	deps: ScimIdentityDeps,
	organizationId: string,
	primaryEmail: string,
): Promise<ScimIdentityResolution> {
	if (!(await deps.scimEntitled(organizationId))) {
		throw scimRefusal(
			"FORBIDDEN",
			"This organization's plan doesn't include SCIM provisioning, so no new user is created. Deactivating and deleting users still work.",
		);
	}
	const domain = emailDomain(primaryEmail);
	const verified = await verifiedSsoDomains(deps.db, organizationId);
	if (domain === null || !verified.has(domain)) {
		throw scimRefusal(
			"FORBIDDEN",
			`${domain ?? "This address"} is not a verified single sign-on domain of this organization. Verify the domain in Alethia before provisioning its users.`,
			"invalidValue",
		);
	}
	const existing = await userIdByEmail(deps.db, primaryEmail);
	return existing === null ? { action: "create" } : { action: "link", userId: existing, profile: "preserve" };
}
