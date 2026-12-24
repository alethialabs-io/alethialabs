// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The code email is sent for a sign-up too: Better Auth's one emailOTP route sends the code for an
// address with an account (sign-in) and for a new one (the account is created when the code is
// verified). The email only ever said "finish signing in … nothing was changed on your account",
// which is wrong for an address that has no account. It now reads the address, and a new one gets
// its own heading, body and footer. The support address comes from the deployment (SUPPORT_EMAIL,
// else the published one), not from the template.

import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	send: vi.fn(async (_args: { react: ReactElement; subject: string; devLog: string }) => undefined),
	hasAccount: vi.fn(async (_email: string) => true),
}));

vi.mock("@/lib/email/guard", () => ({ sendGuardedEmail: h.send }));
vi.mock("@repo/email/config", () => ({
	getEmailConfig: () => ({ from: { auth: "no-reply@auth.example.test" }, configSet: { auth: "auth" } }),
}));
vi.mock("@/lib/auth/address-has-account", () => ({ addressHasAccount: h.hasAccount }));

import { render } from "@react-email/components";
import { LEGAL_ENTITY } from "@repo/legal/entity";
import { sendNoAccountEmail, sendSignInCodeEmail } from "@/lib/email/auth-email";

/** The plain text of the email the last send carried, whitespace collapsed. */
async function lastEmailText(): Promise<string> {
	const args = h.send.mock.calls.at(-1)?.[0];
	if (!args) throw new Error("nothing was sent");
	// `react` is the element the sender built; render it as the transport would.
	return (await render(args.react, { plainText: true })).replace(/\s+/g, " ");
}

beforeEach(() => {
	h.send.mockClear();
	h.hasAccount.mockReset();
	h.hasAccount.mockResolvedValue(true);
	vi.unstubAllEnvs();
});

describe("the code email", () => {
	it("an address with an account gets the sign-in copy", async () => {
		await sendSignInCodeEmail("ada@example.test", "418902");
		expect(h.hasAccount).toHaveBeenCalledWith("ada@example.test");
		const body = await lastEmailText();
		expect(body).toContain("finish signing in to Alethia");
		expect(body).toContain("nothing was changed on your account");
		expect(body).toContain("418 902");
	});

	it("a new address gets the sign-up copy, and is never told nothing changed on an account it does not have", async () => {
		h.hasAccount.mockResolvedValue(false);
		await sendSignInCodeEmail("new@example.test", "418902");
		const body = await lastEmailText();
		expect(body.toLowerCase()).toContain("confirm your email to create your account");
		expect(body).toContain("finish creating your Alethia account");
		expect(body).toContain("no account is created without the code");
		expect(body).toContain("because an Alethia account was requested with this address");
		expect(body).not.toContain("nothing was changed on your account");
		expect(body).not.toContain("finish signing in");
	});

	it("a lookup that fails still sends the code, with the sign-in copy it always had", async () => {
		h.hasAccount.mockRejectedValue(new Error("db down"));
		await sendSignInCodeEmail("ada@example.test", "418902");
		expect(h.send).toHaveBeenCalledTimes(1);
		expect(await lastEmailText()).toContain("finish signing in to Alethia");
	});

	it("keeps the dev log line the self-host and load scripts read the code from", async () => {
		h.hasAccount.mockResolvedValue(false);
		await sendSignInCodeEmail("new@example.test", "418902");
		expect(h.send.mock.calls.at(-1)?.[0].devLog).toBe("sign-in code: 418902");
	});
});

describe("the support address in the auth emails", () => {
	it("is the published one by default", async () => {
		await sendSignInCodeEmail("ada@example.test", "418902");
		expect(await lastEmailText()).toContain(LEGAL_ENTITY.supportEmail);
	});

	it("is the deployment's SUPPORT_EMAIL when it sets one, in both auth emails", async () => {
		vi.stubEnv("SUPPORT_EMAIL", "help@selfhost.example.test");
		await sendSignInCodeEmail("ada@example.test", "418902");
		const code = await lastEmailText();
		expect(code).toContain("help@selfhost.example.test");
		expect(code).not.toContain(LEGAL_ENTITY.supportEmail);

		await sendNoAccountEmail("nobody@example.test", "https://console.example.test/signup");
		const noAccount = await lastEmailText();
		expect(noAccount).toContain("help@selfhost.example.test");
		expect(noAccount).not.toContain(LEGAL_ENTITY.supportEmail);
	});
});
