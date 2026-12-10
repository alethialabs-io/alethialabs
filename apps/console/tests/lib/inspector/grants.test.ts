// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Inspector grants (#9136): what a grant must name, and when it is open — against a FIXED clock, so
// "after the expiry" and "after revocation" are instants the test chooses, not the time it ran.

import { describe, expect, it } from "vitest";
import { grantInputSchema, grantStateAt, INSPECTOR_GRANT_MAX_DAYS, openGrantAt } from "@/lib/inspector/grants";

const NOW = new Date("2027-01-10T09:00:00.000Z");
const EXPIRY = new Date("2027-01-24T09:00:00.000Z");

const body = {
	email: "Maria.Ivanova@NRA.bg",
	personName: "Мария Иванова",
	authority: "НАП, ТД София",
	authorityReference: "П-22221-24-0001",
	expiresAt: EXPIRY.toISOString(),
};

describe("a grant names a person, an authority reference and an expiry", () => {
	it("admits a complete grant, lower-casing the email", () => {
		const parsed = grantInputSchema(NOW).parse(body);
		expect(parsed.email).toBe("maria.ivanova@nra.bg");
		expect(parsed.expiresAt.toISOString()).toBe(EXPIRY.toISOString());
	});

	for (const field of ["email", "personName", "authority", "authorityReference", "expiresAt"] as const) {
		it(`refuses a grant without ${field}`, () => {
			const { [field]: _dropped, ...rest } = body;
			const result = grantInputSchema(NOW).safeParse(rest);
			expect(result.success).toBe(false);
			expect(result.error?.issues.some((i) => i.path[0] === field)).toBe(true);
		});

		if (field !== "expiresAt") {
			it(`refuses a blank ${field}`, () => {
				expect(grantInputSchema(NOW).safeParse({ ...body, [field]: "   " }).success).toBe(false);
			});
		}
	}

	it("refuses an expiry that is not in the future", () => {
		expect(grantInputSchema(NOW).safeParse({ ...body, expiresAt: NOW.toISOString() }).success).toBe(false);
	});

	it(`refuses an expiry more than ${INSPECTOR_GRANT_MAX_DAYS} days away`, () => {
		const far = new Date(NOW.getTime() + (INSPECTOR_GRANT_MAX_DAYS + 1) * 86_400_000).toISOString();
		expect(grantInputSchema(NOW).safeParse({ ...body, expiresAt: far }).success).toBe(false);
	});

	it("refuses a body that tries to set who granted it, or a revocation", () => {
		expect(grantInputSchema(NOW).safeParse({ ...body, grantedBy: "someone@alethialabs.io" }).success).toBe(false);
		expect(grantInputSchema(NOW).safeParse({ ...body, revokedAt: null }).success).toBe(false);
	});
});

describe("when a grant is open (fixed clock)", () => {
	const grant = { expiresAt: EXPIRY, revokedAt: null };

	it("is active before its expiry", () => {
		expect(grantStateAt(grant, NOW)).toBe("active");
		expect(grantStateAt(grant, new Date(EXPIRY.getTime() - 1))).toBe("active");
	});

	it("is expired AT its expiry and after it, without anyone acting", () => {
		expect(grantStateAt(grant, EXPIRY)).toBe("expired");
		expect(grantStateAt(grant, new Date(EXPIRY.getTime() + 1))).toBe("expired");
	});

	it("is revoked from the revocation on, even before the expiry", () => {
		const revokedAt = new Date("2027-01-12T00:00:00.000Z");
		const revoked = { expiresAt: EXPIRY, revokedAt };
		expect(grantStateAt(revoked, new Date(revokedAt.getTime() - 1))).toBe("active");
		expect(grantStateAt(revoked, revokedAt)).toBe("revoked");
		expect(grantStateAt(revoked, new Date(EXPIRY.getTime() + 1))).toBe("revoked");
	});

	it("opens the longest-running active grant, and none once all have ended", () => {
		const shorter = { id: "a", expiresAt: new Date("2027-01-15T00:00:00.000Z"), revokedAt: null };
		const longer = { id: "b", expiresAt: EXPIRY, revokedAt: null };
		const revoked = { id: "c", expiresAt: new Date("2027-03-01T00:00:00.000Z"), revokedAt: NOW };
		expect(openGrantAt([shorter, longer, revoked], NOW)?.id).toBe("b");
		expect(openGrantAt([shorter, longer, revoked], EXPIRY)).toBeNull();
		expect(openGrantAt([], NOW)).toBeNull();
	});
});
