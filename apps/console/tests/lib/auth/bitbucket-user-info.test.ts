// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// Bitbucket's user, read from `/2.0/user` (identity, no `id`, no email) and `/2.0/user/emails`
// (the address). The default generic-OAuth fetch keyed the account on a missing `id`, so every
// Bitbucket link failed with `unable_to_get_user_info` (production, 2026-12-25).

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	bitbucketAccountSubject,
	getBitbucketUserInfo,
	pickBitbucketEmail,
} from "@/lib/auth/bitbucket-user-info";

/** A `/2.0/user` body as Bitbucket answers it: `uuid` and `account_id`, never `id` or `email`. */
const USER = {
	type: "user",
	uuid: "{0f7c1d2e-1111-2222-3333-444455556666}",
	account_id: "557058:abcdef",
	username: "ada",
	nickname: "ada",
	display_name: "Ada Lovelace",
	links: { avatar: { href: "https://avatar.example/ada.png" } },
};

/** Stubs `fetch` with one answer per Bitbucket path; records every request. */
function stubBitbucket(answers: Record<string, Response>): Request[] {
	const seen: Request[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		seen.push(request);
		const path = new URL(request.url).pathname;
		return answers[path] ?? new Response("not found", { status: 404 });
	});
	return seen;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("getBitbucketUserInfo", () => {
	it("maps /2.0/user and the primary confirmed address from /2.0/user/emails", async () => {
		const seen = stubBitbucket({
			"/2.0/user": Response.json(USER),
			"/2.0/user/emails": Response.json({
				values: [
					{ email: "old@example.com", is_primary: false, is_confirmed: true },
					{ email: "ada@example.com", is_primary: true, is_confirmed: true },
				],
			}),
		});

		const info = await getBitbucketUserInfo("tok");

		expect(info).toEqual({
			uuid: USER.uuid,
			account_id: USER.account_id,
			username: "ada",
			nickname: "ada",
			name: "Ada Lovelace",
			email: "ada@example.com",
			emailVerified: true,
			image: "https://avatar.example/ada.png",
		});
		expect(seen.map((r) => r.headers.get("authorization"))).toEqual(["Bearer tok", "Bearer tok"]);
		// The account key comes from the profile, and it is the uuid.
		expect(bitbucketAccountSubject(info)).toBe(USER.uuid);
	});

	it("still answers the identity when the token may not read addresses (403)", async () => {
		stubBitbucket({
			"/2.0/user": Response.json(USER),
			"/2.0/user/emails": Response.json({ error: { message: "forbidden" } }, { status: 403 }),
		});

		const info = await getBitbucketUserInfo("tok");

		expect(info?.uuid).toBe(USER.uuid);
		expect(info?.email).toBeUndefined();
		expect(info?.emailVerified).toBe(false);
	});

	it("answers null when the identity itself cannot be read", async () => {
		stubBitbucket({ "/2.0/user": new Response("unauthorized", { status: 401 }) });
		expect(await getBitbucketUserInfo("tok")).toBeNull();
		expect(await getBitbucketUserInfo(undefined)).toBeNull();
	});

	it("answers null for a profile with no uuid rather than keying an account on nothing", async () => {
		stubBitbucket({ "/2.0/user": Response.json({ username: "ada" }) });
		expect(await getBitbucketUserInfo("tok")).toBeNull();
		expect(() => bitbucketAccountSubject({ username: "ada" })).toThrow(/uuid/);
	});
});

describe("pickBitbucketEmail", () => {
	it("prefers the primary confirmed address, then any confirmed one, then the primary unverified", () => {
		expect(
			pickBitbucketEmail([
				{ email: "a@x", isPrimary: false, isConfirmed: true },
				{ email: "b@x", isPrimary: true, isConfirmed: true },
			]),
		).toEqual({ email: "b@x", verified: true });
		expect(
			pickBitbucketEmail([
				{ email: "p@x", isPrimary: true, isConfirmed: false },
				{ email: "c@x", isPrimary: false, isConfirmed: true },
			]),
		).toEqual({ email: "c@x", verified: true });
		expect(pickBitbucketEmail([{ email: "p@x", isPrimary: true, isConfirmed: false }])).toEqual({
			email: "p@x",
			verified: false,
		});
		expect(pickBitbucketEmail([])).toBeUndefined();
	});
});
