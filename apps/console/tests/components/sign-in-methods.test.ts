// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The provider step's arrangement around the last-used method. Each expectation is written
// out by hand rather than derived from OAUTH_PROVIDERS, so a change to the constants has to
// change this file too.

import { describe, expect, it } from "vitest";

import { arrangeSignInMethods } from "@/components/auth/sign-in-methods";
import type { AuthMethod } from "@/lib/stores/use-auth-prefs-store";

describe("arrangeSignInMethods", () => {
	it("keeps today's layout when nothing is remembered", () => {
		expect(arrangeSignInMethods(null)).toEqual({
			lead: null,
			wide: "github",
			grid: ["google", "gitlab", "bitbucket"],
			emailBelow: true,
			passkeyBelow: false,
		});
	});

	it("leads with a remembered GitHub and leaves the other three on the row", () => {
		expect(arrangeSignInMethods("github")).toEqual({
			lead: "github",
			wide: null,
			grid: ["google", "gitlab", "bitbucket"],
			emailBelow: true,
			passkeyBelow: false,
		});
	});

	it("leads with a remembered GitLab and moves GitHub onto the row in its place", () => {
		expect(arrangeSignInMethods("gitlab")).toEqual({
			lead: "gitlab",
			wide: null,
			grid: ["github", "google", "bitbucket"],
			emailBelow: true,
			passkeyBelow: false,
		});
	});

	it("leads with a remembered Bitbucket", () => {
		expect(arrangeSignInMethods("bitbucket")).toEqual({
			lead: "bitbucket",
			wide: null,
			grid: ["github", "google", "gitlab"],
			emailBelow: true,
			passkeyBelow: false,
		});
	});

	it("leads with a remembered Google", () => {
		expect(arrangeSignInMethods("google")).toEqual({
			lead: "google",
			wide: null,
			grid: ["github", "gitlab", "bitbucket"],
			emailBelow: true,
			passkeyBelow: false,
		});
	});

	it("leads with remembered email, keeps the providers as today, and drops the second email button", () => {
		expect(arrangeSignInMethods("email")).toEqual({
			lead: "email",
			wide: "github",
			grid: ["google", "gitlab", "bitbucket"],
			emailBelow: false,
			passkeyBelow: false,
		});
	});

	it("never offers a method twice or drops one", () => {
		const every: (AuthMethod | null)[] = [null, "github", "google", "gitlab", "bitbucket", "email", "passkey"];
		for (const passkeys of [false, true]) {
			for (const last of every) {
				const { lead, wide, grid, emailBelow, passkeyBelow } = arrangeSignInMethods(last, passkeys);
				const shown = [lead, wide, ...grid, emailBelow ? "email" : null, passkeyBelow ? "passkey" : null].filter(
					(m) => m !== null,
				);
				expect(new Set(shown).size).toBe(shown.length);
				const all = ["bitbucket", "email", "github", "gitlab", "google"];
				expect([...shown].sort()).toEqual(passkeys ? [...all, "passkey"].sort() : all);
			}
		}
	});

	// EDN-E9-UI (#8656 Q8): a passkey is a remembered method where passkeys are offered.
	it("offers a passkey below email where passkeys are offered", () => {
		expect(arrangeSignInMethods(null, true)).toEqual({
			lead: null,
			wide: "github",
			grid: ["google", "gitlab", "bitbucket"],
			emailBelow: true,
			passkeyBelow: true,
		});
	});

	it("leads with a remembered passkey and keeps the providers and email as today", () => {
		expect(arrangeSignInMethods("passkey", true)).toEqual({
			lead: "passkey",
			wide: "github",
			grid: ["google", "gitlab", "bitbucket"],
			emailBelow: true,
			passkeyBelow: false,
		});
	});

	it("ignores a remembered passkey where passkeys are not offered", () => {
		expect(arrangeSignInMethods("passkey", false)).toEqual(arrangeSignInMethods(null, false));
	});
});
