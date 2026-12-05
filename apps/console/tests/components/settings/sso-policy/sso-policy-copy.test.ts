// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The Enforcement section's sentences (EDN-E5-UI, #8650), one definition each.

import { describe, expect, it } from "vitest";
import {
	joinPhrase,
	lockoutSplit,
	membersPhrase,
	ownerEntriesActivityHref,
	providerLabelOf,
	turnedOnBy,
} from "@/components/settings/sso-policy/sso-policy-copy";
import { activityFiltersFromUrl } from "@/components/settings/activity/activity-filters";

describe("sso-policy copy", () => {
	it("joins and counts in plain English", () => {
		expect(joinPhrase([], "and")).toBe("");
		expect(joinPhrase(["a"], "and")).toBe("a");
		expect(joinPhrase(["a", "b"], "or")).toBe("a or b");
		expect(joinPhrase(["a", "b", "c"], "and")).toBe("a, b and c");
		expect(membersPhrase(1)).toBe("1 member");
		expect(membersPhrase(73)).toBe("73 members");
	});

	it("names the one verified provider, or none in particular", () => {
		expect(providerLabelOf(["okta"])).toBe("okta");
		expect(providerLabelOf(["okta", "entra"])).toBe("your identity provider");
		expect(providerLabelOf([])).toBe("your identity provider");
	});

	it("splits the lock-out count by reason, leaving out a reason nobody falls under", () => {
		expect(lockoutSplit({ no_sso_identity: 61, outside_verified_domains: 12 }, "okta", ["acme.com"])).toEqual([
			"61 never signed in through okta",
			"12 outside acme.com",
		]);
		expect(lockoutSplit({ no_sso_identity: 0, outside_verified_domains: 4 }, "okta", ["a.com", "b.com"])).toEqual([
			"4 outside the verified domains",
		]);
	});

	it("says who turned it on, or only when once the account is gone", () => {
		expect(turnedOnBy({ name: "Ana Petrova", email: "ana@acme.com" }, "5 Dec 2026")).toBe("Turned on by Ana Petrova on 5 Dec 2026.");
		expect(turnedOnBy({ name: null, email: "ana@acme.com" }, "5 Dec 2026")).toBe("Turned on by ana@acme.com on 5 Dec 2026.");
		expect(turnedOnBy(null, "5 Dec 2026")).toBe("Turned on on 5 Dec 2026.");
	});

	it("links to Activity with exactly the owner email-code filter selected (#8650 Q8)", () => {
		const href = ownerEntriesActivityHref("acme");
		const url = new URL(href, "https://console.example");
		expect(url.pathname).toBe("/acme/~/settings/activity");
		expect(activityFiltersFromUrl(url.searchParams).eventTokens).toEqual(["type:session"]);
	});
});
