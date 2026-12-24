// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { getEmailConfig } from "@repo/email/config";
import { sendGuardedEmail } from "./guard";
import { supportAddress } from "./support-address";
import {
	ConfirmationCodeEmail,
	type CodePurpose,
	subject as confirmationSubject,
} from "@/emails/confirmation-code";
import { addressHasAccount } from "@/lib/auth/address-has-account";
import { log } from "@/lib/observability/log";
import {
	NoAccountEmail,
	subject as noAccountSubject,
} from "@/emails/no-account";

/**
 * What a code sent to `email` is for: signing in to an account that exists, or creating one. The
 * same Better Auth route sends both (emailOTP creates the user when the code is verified), so the
 * address is the only thing that tells them apart. A lookup that fails is said as a sign-in, the
 * copy the email always had, rather than holding the code back.
 */
async function codePurpose(email: string): Promise<CodePurpose> {
	try {
		return (await addressHasAccount(email)) ? "sign-in" : "sign-up";
	} catch (err) {
		log.warn("[auth] could not tell a sign-up code from a sign-in code; sending the sign-in copy", { err });
		return "sign-in";
	}
}

/**
 * Sends the 6-digit code from the auth/security stream (no-reply@auth.*), worded for what it is
 * for: finishing a sign-in, or creating an account (a new address). The support address in it is
 * the deployment's (`supportAddress`). When SES is unconfigured the code is logged (dev) — the
 * same zero-manual fallback as before.
 */
export async function sendSignInCodeEmail(
	to: string,
	code: string,
	expiryMinutes = 10,
): Promise<void> {
	const config = getEmailConfig();
	const purpose = await codePurpose(to);
	await sendGuardedEmail({
		from: config.from.auth,
		configurationSetName: config.configSet.auth,
		to,
		subject: confirmationSubject,
		react: ConfirmationCodeEmail({ code, expiryMinutes, purpose, supportEmail: supportAddress() }),
		devLog: `sign-in code: ${code}`,
	});
}

/**
 * Sent when a sign-in code is requested for an address with no account — instead
 * of silently creating one, we point the person to sign up. Auth/security stream.
 */
export async function sendNoAccountEmail(
	to: string,
	signupUrl: string,
): Promise<void> {
	const config = getEmailConfig();
	await sendGuardedEmail({
		from: config.from.auth,
		configurationSetName: config.configSet.auth,
		to,
		subject: noAccountSubject,
		react: NoAccountEmail({ email: to, signupUrl, supportEmail: supportAddress() }),
		devLog: `no account for ${to}`,
	});
}
