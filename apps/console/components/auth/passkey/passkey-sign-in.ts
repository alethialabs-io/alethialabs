"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// PASSKEY SIGN-IN ON /login (EDN-E9-UI, #8656): "Sign in with a passkey" on the sign-in options, and
// the browser's own autofill offering saved passkeys in the email field (conditional mediation).
//
// Both are `authClient.signIn.passkey()`, a discoverable-credential sign-in: no email is needed
// first, the browser lets the person pick a passkey and the passkey plugin finds the account from
// it. The session it creates records `signInMethod = passkey` (lib/auth/index.ts), which satisfies
// every second-factor policy at once.
//
// Offered only where the passkey plugin is mounted (the login page asks the auth server) and the
// browser has WebAuthn. The autofill is started only where the browser says conditional mediation
// is available; a browser that cannot simply shows the field as today.

/**
 * Said on the sign-in form when a passkey sign-in did not complete. The form says it in the
 * interface language (`auth.form.errors.passkeyFailed`, the same English); this constant is the
 * English the tests assert.
 */
export const PASSKEY_SIGN_IN_FAILED = "No passkey was used. Try again, or continue with an email code.";

/** The autocomplete tokens of the email field where passkeys are offered: an address, or a saved passkey. */
export const PASSKEY_AUTOCOMPLETE = "username webauthn";

/** Whether the browser can offer saved passkeys in a field's autofill (conditional mediation). */
export async function conditionalMediationAvailable(): Promise<boolean> {
	if (typeof window === "undefined" || typeof window.PublicKeyCredential !== "function") return false;
	const ask: unknown = Reflect.get(window.PublicKeyCredential, "isConditionalMediationAvailable");
	if (typeof ask !== "function") return false;
	try {
		const answer: unknown = await ask.call(window.PublicKeyCredential);
		return answer === true;
	} catch {
		return false;
	}
}

/**
 * Whether a passkey sign-in's failure should be said at all. An autofill ceremony that ended
 * because the person typed an address instead (or left the step) is not a failure: the browser
 * aborts it, and the form says nothing. A button press that did not complete always says so.
 */
export function shouldReportPasskeyFailure(autoFill: boolean, error: { code?: string } | null | undefined): boolean {
	if (!error) return false;
	if (!autoFill) return true;
	const code = error.code ?? "";
	return code !== "ERROR_CEREMONY_ABORTED" && code !== "AUTH_CANCELLED" && code !== "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY";
}
