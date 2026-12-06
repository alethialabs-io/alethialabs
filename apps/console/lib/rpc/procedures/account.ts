// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// The signed-in PERSON's own reads (ADR 0005 D1), as opposed to an org's: the account dialog reads
// them over the GET read router rather than as server actions. They answer the same at every org
// address, because they belong to the person.

import { and, asc, eq, ne } from "drizzle-orm";
import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { UnauthorizedError } from "@/lib/auth/errors";
import { getOwnerScope } from "@/lib/auth/owner";
import { getServiceDb } from "@/lib/db";
import { member, organization, orgSignInPolicy } from "@/lib/db/schema";
import { getSignInPolicyGate } from "@/lib/enterprise";
import { releaseEmailsConfig } from "@/lib/release-emails/config";
import { releaseContactsFor } from "@/lib/release-emails/ses";
import { readReleaseSubscription, type ReleaseEmailsState } from "@/lib/release-emails/subscription";
import { query } from "@/lib/rpc/base";

/**
 * Whether the signed-in person gets release emails, read from the SES contact list for their own
 * address (from the session, never from the request's input). `available: false` where release emails
 * are not offered (a self-managed instance, or before the SES contact list is configured), so the
 * dialog hides the switch.
 */
export async function readReleaseEmails(): Promise<ReleaseEmailsState> {
	const config = releaseEmailsConfig();
	if (!config) return { available: false };
	const session = await auth.api.getSession({ headers: await headers() });
	if (!session?.user) throw new UnauthorizedError();
	return { available: true, subscribed: await readReleaseSubscription(releaseContactsFor(config), session.user.email) };
}

/** One organization the signed-in person belongs to that requires a second factor. */
export interface SecondFactorRequirement {
	orgId: string;
	/** The organization's display name, as the notices name it. */
	name: string;
	/** Its slug, for a link to it. */
	slug: string;
	/** Whether only a passkey or security key counts there. */
	passkeyOnly: boolean;
}

/** What the person's organizations ask of their second factor (#8656 Q9). */
export interface SecondFactorRequirements {
	requirements: SecondFactorRequirement[];
}

/**
 * The organizations the signed-in person is an ACTIVE member of that require a second factor, and
 * whether each counts only a passkey (#8656 Q9): what the account dialog's Sign-in security section
 * reads to say "acme requires a second factor" before the gate asks, and to warn before a removal
 * leaves the person short of one. The person comes from the session (`getOwnerScope`), never from
 * the input, and only the two policy columns are read, so nothing about an organization's other
 * settings leaves this read. The personal organization has no policy; a build with no sign-in policy
 * gate enforces none, so it answers none.
 */
export async function readSecondFactorRequirements(): Promise<SecondFactorRequirements> {
	if (!getSignInPolicyGate()) return { requirements: [] };
	const { userId } = await getOwnerScope();
	const rows = await getServiceDb()
		.select({
			orgId: organization.id,
			name: organization.name,
			slug: organization.slug,
			passkeyOnly: orgSignInPolicy.second_factor_phishing_resistant_only,
		})
		.from(member)
		.innerJoin(organization, eq(organization.id, member.organizationId))
		.innerJoin(orgSignInPolicy, eq(orgSignInPolicy.org_id, member.organizationId))
		.where(
			and(
				eq(member.userId, userId),
				eq(member.status, "active"),
				ne(member.organizationId, userId),
				eq(orgSignInPolicy.require_second_factor, true),
			),
		)
		.orderBy(asc(organization.name), asc(organization.id));
	return { requirements: rows.map((r) => ({ ...r, slug: r.slug ?? r.orgId })) };
}

/** The account domain's read procedures. */
export const accountRouter = {
	releaseEmails: query.handler(() => readReleaseEmails()),
	secondFactorRequirements: query.handler(() => readSecondFactorRequirements()),
};
