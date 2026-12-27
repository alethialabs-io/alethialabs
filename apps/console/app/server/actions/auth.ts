"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Pre-auth gate for the passwordless email flow. On the login page we refuse to
// silently create an account: an unknown address gets a "no account — sign up"
// email instead of a sign-in code. Signup proceeds normally (emailOTP creates the
// user on verify).
//
// The one export, requestEmailCode, is the PRE-auth surface, and carries the exception marker
// check-action-boundary.mjs requires — on the export itself, where it excuses that export and no
// other. The login answer is observable to the client (auth-form.tsx branches to a "no-account"
// step); that is the screen's current design, not this action's choice.
//
// Every request is counted per client network, per address on that network and per mailbox
// (lib/auth/email-step-limits.ts)
// before anything is read or sent. The "no account" email goes out after the response, so the
// response takes the same time whichever answer it carries.

import { headers } from "next/headers";
import { after } from "next/server";
import { addressHasAccount } from "@/lib/auth/address-has-account";
import {
	addressOnNetwork,
	admitEmailStep,
	mailboxOf,
	networkSubject,
	normalizeAddress,
} from "@/lib/auth/email-step-limits";
import { trustedClientIp } from "@/lib/auth/trusted-ip";
import { getAuthConfig } from "@/lib/config/auth";
import { sendNoAccountEmail } from "@/lib/email/auth-email";
import { log } from "@/lib/observability/log";

export type AuthMode = "login" | "signup";

export interface RequestEmailCodeResult {
	/** "send-otp": caller should send the verification code. "no-account": a
	 *  sign-up email was sent instead — do not send a code. "rate-limited": too
	 *  many requests for this address or network — nothing was sent. */
	outcome: "send-otp" | "no-account" | "rate-limited";
}

/**
 * Counts one request against the client network's bucket (when the trusted client address is
 * known), the address-on-this-network bucket and the mailbox's higher ceiling. False when any is
 * full or the store cannot answer.
 */
async function admitRequest(address: string): Promise<boolean> {
	const network = networkSubject(trustedClientIp(await headers()));
	if (network !== null && !(await admitEmailStep("request-network", network))) return false;
	if (!(await admitEmailStep("request-address-network", addressOnNetwork(address, network)))) return false;
	return admitEmailStep("request-mailbox", mailboxOf(address));
}

/**
 * Decides whether to proceed with an email sign-in code. On `login`, an address
 * with no account is emailed a "create an account" message and we return
 * `no-account` (no user is created). `signup` always proceeds. Either mode answers
 * `rate-limited`, sending nothing, once the address or the network is over its limit.
 *
 * action-boundary-ok: the sign-in request itself — no session can exist yet; it reads `user` only to answer "does this address exist?"
 */
export async function requestEmailCode({
	email,
	mode,
}: {
	email: string;
	mode: AuthMode;
}): Promise<RequestEmailCodeResult> {
	const normalized = normalizeAddress(email);

	if (!(await admitRequest(normalized))) return { outcome: "rate-limited" };

	if (mode === "login" && !(await addressHasAccount(normalized))) {
		const signupUrl = `${getAuthConfig().baseURL}/signup`;
		after(() =>
			sendNoAccountEmail(normalized, signupUrl).catch((e: unknown) =>
				log.error("[auth] no-account email failed", { err: e }),
			),
		);
		return { outcome: "no-account" };
	}

	return { outcome: "send-otp" };
}
