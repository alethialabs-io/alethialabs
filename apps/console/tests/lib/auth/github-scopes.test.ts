// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitHub sign-in no longer asks for the OAuth `repo` scope (#7011, decision M27). The options are
// handed to Better Auth's REAL GitHub provider and the authorization URL it builds is read back, so
// the test sees what GitHub would be asked for, not a field of our own config.

import { github } from "better-auth/social-providers";
import { describe, expect, it } from "vitest";
import { githubSignInProvider } from "@/lib/auth/github-provider";

/** The `scope` parameter of the authorization URL the provider builds, split into its scopes. */
async function requestedScopes(): Promise<string[]> {
	const provider = github(githubSignInProvider({ clientId: "gh-id", clientSecret: "gh-sec" }));
	const url = await provider.createAuthorizationURL({
		state: "state-1",
		codeVerifier: "verifier-1234567890-verifier-1234567890-abcd",
		redirectURI: "https://app.test/api/auth/callback/github",
	});
	return (url.searchParams.get("scope") ?? "").split(/[ ,]+/).filter(Boolean);
}

describe("GitHub sign-in scopes", () => {
	it("does not request the repo scope", async () => {
		const scopes = await requestedScopes();
		expect(scopes).not.toContain("repo");
		// Nothing else that reaches repository contents either.
		expect(scopes.filter((s) => s.startsWith("repo") || s.includes("public_repo"))).toEqual([]);
	});

	it("still requests the identity scopes sign-in needs", async () => {
		expect((await requestedScopes()).sort()).toEqual(["read:user", "user:email"]);
	});

	it("keeps the profile mapping existing accounts sign in through", () => {
		const options = githubSignInProvider({ clientId: "gh-id", clientSecret: "gh-sec" });
		expect(options.clientId).toBe("gh-id");
		expect(options.mapProfileToUser).toBeTypeOf("function");
	});
});
