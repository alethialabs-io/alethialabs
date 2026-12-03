// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which account addresses are subscribed to release emails by default (lib/release-emails/
// eligibility.ts). Every address added is mailed at the next release, and a bounce counts against the
// SES account, so the default skips what cannot or should not receive mail.

import { describe, expect, it } from "vitest";
import { releaseEmailSkipReason } from "@/lib/release-emails/eligibility";

describe("releaseEmailSkipReason", () => {
	it.each([
		"ada@acme.io",
		"ada.lovelace@gmail.com",
		"ada+billing@acme.io",
		"team@alethialabs.io",
		"x@sub.company.co.uk",
	])("subscribes %s by default", (email) => {
		expect(releaseEmailSkipReason(email)).toBeNull();
	});

	it.each([
		["user@mailinator.com", "disposable"],
		["user@x.yopmail.com", "disposable"],
		["e2e-user@e2e.test", "reserved-domain"],
		["a@alethia.test", "reserved-domain"],
		["a@acme.example", "reserved-domain"],
		["a@host.invalid", "reserved-domain"],
		["a@box.localhost", "reserved-domain"],
		["jordan@example.com", "reserved-domain"],
		["jordan@mail.example.org", "reserved-domain"],
		["jordan@company.com", "reserved-domain"],
		["qa+e2e@acme.io", "test-alias"],
		["ops+test1@acme.io", "test-alias"],
		["ci+smoke@acme.io", "test-alias"],
		["not-an-address", "malformed"],
		["@acme.io", "malformed"],
		["a@localhost", "malformed"],
		["a b@acme.io", "malformed"],
	])("skips %s as %s", (email, reason) => {
		expect(releaseEmailSkipReason(email)).toBe(reason);
	});
});
