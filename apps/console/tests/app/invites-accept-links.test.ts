// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// No address in a link Alethia makes for an invitation (2026-12-21). The email links with the token
// alone, and the accept page resolves the address from it on the server — only for a pending,
// unexpired invitation, with one null for every other case, and never by sending a non-uuid to the
// database.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	rows: [] as { email: string }[],
	fail: false,
	selects: 0,
}));

vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => {
			h.selects += 1;
			return {
				from: () => ({
					where: () => ({
						limit: () => (h.fail ? Promise.reject(new Error("db down")) : Promise.resolve(h.rows)),
					}),
				}),
			};
		},
	}),
}));

import {
	invitedAddressForToken,
	isInvitationToken,
} from "@/app/(public)/invites/accept/invited-address-read";
import { inviteAcceptUrl } from "@/lib/email/notify-email";

const TOKEN = "0b5f0c1e-8a43-4d2e-9a43-2f6f8b1c7d10";

beforeEach(() => {
	h.rows = [];
	h.fail = false;
	h.selects = 0;
});

describe("the invitation email's accept link", () => {
	it("carries the token and nothing else", () => {
		const url = new URL(inviteAcceptUrl("https://alethialabs.io", TOKEN));
		expect(url.pathname).toBe("/invites/accept");
		expect([...url.searchParams.keys()]).toEqual(["token"]);
		expect(url.searchParams.get("token")).toBe(TOKEN);
		expect(url.href).not.toContain("@");
	});
});

describe("invitedAddressForToken", () => {
	it("answers the address of a pending, unexpired invitation", async () => {
		h.rows = [{ email: "ada@example.com" }];
		await expect(invitedAddressForToken(TOKEN)).resolves.toBe("ada@example.com");
	});

	it("answers null when no pending, unexpired invitation matches", async () => {
		await expect(invitedAddressForToken(TOKEN)).resolves.toBeNull();
	});

	it.each([null, undefined, "", "e2e-fake-token", `${TOKEN}' OR 1=1`, "inv-1"])(
		"never asks the database about %j",
		async (token) => {
			await expect(invitedAddressForToken(token)).resolves.toBeNull();
			expect(h.selects).toBe(0);
		},
	);

	it("answers null, never throws, when the read fails", async () => {
		h.fail = true;
		await expect(invitedAddressForToken(TOKEN)).resolves.toBeNull();
	});

	it("knows a token by its uuid shape", () => {
		expect(isInvitationToken(TOKEN)).toBe(true);
		expect(isInvitationToken(TOKEN.toUpperCase())).toBe(true);
		expect(isInvitationToken("not-a-uuid")).toBe(false);
	});
});
