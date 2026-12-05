// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the SSO step-up screen and its start route read (EDN-E5-UI, #8650).
//
// NOT THROUGH `currentActor()` / `authorizeInOrg()`. Those run the sign-in policy gate, which is
// what sent the person here: asking it again would redirect back to this screen forever. So the
// person is the request's own session (the caller passes its user id), the organization is the
// `org` parameter read through the service connection, and both are held to one rule before
// anything is shown: the person is an ACTIVE member of that organization. Anyone else gets null,
// which reveals nothing about whether the organization exists.
//
// Only VERIFIED providers are offered: an unverified one cannot sign anyone in (the SSO plugin
// refuses it) and the gate would not accept a session from it.

import "server-only";

import { and, asc, eq } from "drizzle-orm";
import { STEP_UP_PATHS } from "@/lib/auth/step-up";
import { getServiceDb } from "@/lib/db";
import { member, organization, ssoProvider } from "@/lib/db/schema";
import { isActiveOrgOwner } from "@/lib/rpc/procedures/sso-enforcement";

/** A uuid in its canonical text form: the only shape an organization id has. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One verified provider, with its verified domains lowercased. */
export interface StepUpSsoProvider {
	providerId: string;
	domains: string[];
}

/** What the step-up screen shows one person for one organization. */
export interface StepUpSsoContext {
	org: { id: string; name: string; slug: string };
	/** Whether the person is an ACTIVE owner, who keeps the email-code route. */
	owner: boolean;
	/** The organization's verified providers, the one matching the person's email domain first. */
	providers: StepUpSsoProvider[];
}

/** The domain of an email address, lowercased; empty when it has none. */
function domainOf(email: string): string {
	const at = email.lastIndexOf("@");
	return at < 0 ? "" : email.slice(at + 1).trim().toLowerCase();
}

/** A provider row's domains: the column may list several, comma-separated. */
function domainsOf(column: string): string[] {
	return column
		.split(",")
		.map((d) => d.trim().toLowerCase())
		.filter(Boolean);
}

/**
 * `providers` with the ones whose domain is `email`'s first (#8650 Q4), each group in its given
 * order. A stable partition, so the list does not reshuffle between visits.
 */
export function providersForEmail(providers: readonly StepUpSsoProvider[], email: string): StepUpSsoProvider[] {
	const domain = domainOf(email);
	const matching = providers.filter((p) => p.domains.includes(domain));
	return [...matching, ...providers.filter((p) => !p.domains.includes(domain))];
}

/**
 * The step-up screen's facts for person `userId` (address `email`) entering organization `orgId`, or
 * null when `orgId` is not an organization they are an active member of.
 */
export async function readStepUpSso(userId: string, email: string, orgId: string): Promise<StepUpSsoContext | null> {
	if (!UUID.test(orgId)) return null;
	const db = getServiceDb();
	const [org] = await db
		.select({ id: organization.id, name: organization.name, slug: organization.slug })
		.from(organization)
		.innerJoin(member, eq(member.organizationId, organization.id))
		.where(and(eq(organization.id, orgId), eq(member.userId, userId), eq(member.status, "active")))
		.limit(1);
	if (!org) return null;
	const [owner, rows] = await Promise.all([
		isActiveOrgOwner(userId, orgId),
		db
			.select({ providerId: ssoProvider.providerId, domain: ssoProvider.domain })
			.from(ssoProvider)
			.where(and(eq(ssoProvider.organizationId, orgId), eq(ssoProvider.domainVerified, true)))
			.orderBy(asc(ssoProvider.providerId)),
	]);
	const providers = rows.map((r) => ({ providerId: r.providerId, domains: domainsOf(r.domain) }));
	return {
		org: { id: org.id, name: org.name, slug: org.slug ?? org.id },
		owner,
		providers: providersForEmail(providers, email),
	};
}

/**
 * The step-up screen for organization `org`, returning to `next`, with `extra` (the error, the
 * provider) on it. `stepUpHref` (lib/auth/step-up.ts) builds the same address without `extra`.
 */
export function stepUpScreen(org: string, next: string | null, extra: Record<string, string> = {}): string {
	const query = new URLSearchParams({ org });
	if (next) query.set("next", next);
	for (const [key, value] of Object.entries(extra)) query.set(key, value);
	return `${STEP_UP_PATHS.sso}?${query.toString()}`;
}
