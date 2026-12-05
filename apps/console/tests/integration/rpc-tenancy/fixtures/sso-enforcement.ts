// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `ssoEnforcement.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { and, eq, inArray } from "drizzle-orm";
import { ssoProvider } from "@/lib/db/schema";
import { type Org, type TenancyFeature, field } from "../kit";

/** EDN-E5's markers, written by `seed` below: the domain of each org's one domain-VERIFIED provider. */
const verifiedDomain: Record<Org, string> = { x: "", y: "" };

/** The `ssoEnforcement.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "ssoEnforcement",
	fixtures: {
		// EDN-E5: enforced single sign-on. The read is `member:view` (U holds it) and lists the addressed
		// org's verified domains; each org has one verified provider of its own (W's). Community resolves
		// to U's personal scope, which has none.
		"ssoEnforcement.state": {
			kind: "org-scoped",
			input: undefined,
			markers: (out) => {
				const domains = field(out, "verifiedDomains");
				const lists = (domain: string) => Array.isArray(domains) && domains.includes(domain);
				return { x: lists(verifiedDomain.x), y: lists(verifiedDomain.y) };
			},
		},
	},
	// EDN-E5's markers: one provider per org whose domain is VERIFIED (the shared world's #6129 ones are
	// not), so the enforcement read's `verifiedDomains` names exactly its org's. No policy row is
	// written, so the sign-in policy gate asks nothing of any session here.
	async seed({ db, orgs, users }) {
		for (const org of ["x", "y"] as const) {
			const orgId = orgs[org];
			const domain = `it-edn-e5-${org}-${orgId.slice(0, 8)}.example.test`;
			await db.insert(ssoProvider).values({
				issuer: `https://it-edn-e5-${org}.example.test`,
				domain,
				providerId: `it-edn-e5-${org}-${orgId.slice(0, 8)}`,
				oidcConfig: JSON.stringify({ clientId: `it-edn-e5-${org}` }),
				userId: users.w,
				organizationId: orgId,
				domainVerified: true,
			});
			verifiedDomain[org] = domain;
		}
	},
	// Only the verified providers this feature wrote; the shared cleanup removes the rest of the orgs'.
	async cleanup({ db, orgs }) {
		await db
			.delete(ssoProvider)
			.where(and(inArray(ssoProvider.organizationId, [orgs.x, orgs.y]), eq(ssoProvider.domainVerified, true)));
	},
};
