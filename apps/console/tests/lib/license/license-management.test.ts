// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E4 (#6939): who may manage the instance license. `license:manage` is decided at INSTANCE
// scope: an instance admin holds it everywhere; an org's grant stands for it only when that org is
// the instance's only one; the hosted service has no license at all. Every expected value is written
// out by hand.

import { describe, expect, it, vi } from "vitest";
import { decideLicenseManagement, type LicenseManagementFacts } from "@/lib/license/manage";
import { BUILT_IN_ROLES, isPermissionKey } from "@/lib/authz/registry";

/** Facts for a self-managed, single-organization instance with no admins named, owner holding the verb. */
function facts(overrides: Partial<LicenseManagementFacts> = {}): LicenseManagementFacts {
	return {
		hosted: false,
		instanceAdmin: false,
		singleOrganization: true,
		adminEmails: [],
		holdsVerb: async () => true,
		...overrides,
	};
}

describe("decideLicenseManagement", () => {
	it("one organization: the PDP's answer for license:manage stands (its owners by default)", async () => {
		expect(await decideLicenseManagement(facts())).toEqual({ canManage: true, contact: { kind: "org-owners" } });
		expect(await decideLicenseManagement(facts({ holdsVerb: async () => false }))).toEqual({
			canManage: false,
			contact: { kind: "org-owners" },
		});
	});

	it("more than one organization: an org's owner does NOT manage the instance license", async () => {
		const holdsVerb = vi.fn(async () => true);
		expect(await decideLicenseManagement(facts({ singleOrganization: false, holdsVerb }))).toEqual({
			canManage: false,
			contact: { kind: "nobody" },
		});
		// The org grant is not even asked: it cannot stand for the instance.
		expect(holdsVerb).not.toHaveBeenCalled();
	});

	it("an instance admin manages it on a multi-org instance, without any org grant", async () => {
		expect(
			await decideLicenseManagement(
				facts({ singleOrganization: false, instanceAdmin: true, adminEmails: ["ops@example.com"], holdsVerb: async () => false }),
			),
		).toEqual({ canManage: true, contact: { kind: "instance-admins", emails: ["ops@example.com"] } });
	});

	it("named admins are who everyone else is told to ask", async () => {
		expect(
			await decideLicenseManagement(facts({ singleOrganization: false, adminEmails: ["a@example.com", "b@example.com"] })),
		).toEqual({ canManage: false, contact: { kind: "instance-admins", emails: ["a@example.com", "b@example.com"] } });
	});

	it("the hosted service has no license to manage, for anyone", async () => {
		expect(await decideLicenseManagement(facts({ hosted: true, instanceAdmin: true }))).toEqual({
			canManage: false,
			contact: { kind: "org-owners" },
		});
	});
});

describe("license:manage in the registry", () => {
	it("is a permission, carried by owner and not by admin, operator or viewer", () => {
		expect(isPermissionKey("license:manage")).toBe(true);
		expect(BUILT_IN_ROLES.owner).toBe("*");
		expect(BUILT_IN_ROLES.admin).not.toContain("license:manage");
		expect(BUILT_IN_ROLES.operator).not.toContain("license:manage");
		expect(BUILT_IN_ROLES.viewer).not.toContain("license:manage");
	});
});
