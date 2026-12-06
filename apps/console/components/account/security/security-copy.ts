// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The sentences Sign-in security, the step-up screens and the sign-in form say about second
// factors (EDN-E9-UI, #8656), and the pure helpers behind them, kept apart from the components so
// each can be tested without a browser.
//
// A refusal the enterprise module answers (FACTOR_REFUSALS in ee/src/session-policy/second-factor.ts)
// is shown in its own words: the action hands the sentence through, and nothing here restates it.
// What is here is the console's own copy around it.

import { slugifyOrEmpty } from "@/lib/utils/slugify";

/** How many recovery codes left counts as "running low": the same line the step-up toast uses. */
export const RECOVERY_CODES_LOW = 3;

/** Said when the browser's passkey prompt was closed, refused or timed out. */
export const PASSKEY_CANCELLED = "No passkey was used. The prompt was closed or timed out.";

/** Said when adding a passkey was cancelled the same way. */
export const PASSKEY_NOT_ADDED = "No passkey was added. The prompt was closed or timed out.";

/** Said when the browser has no WebAuthn at all. */
export const PASSKEY_UNSUPPORTED =
	"This browser cannot create passkeys. Use a current Chrome, Safari, Edge or Firefox, or set up an authenticator app instead.";

/** Said when the passkey is already registered to this account. */
export const PASSKEY_ALREADY_ADDED = "This passkey is already on your account.";

/** The refusal code the module answers when a change to the factors needs a proof first. */
export const SECOND_FACTOR_REQUIRED = "SECOND_FACTOR_REQUIRED";

/** The refusal code for a factor locked after five wrong codes. */
export const FACTOR_LOCKED = "FACTOR_LOCKED";

/**
 * The module's FACTOR_LOCKED sentence (ee/src/session-policy/second-factor.ts `FACTOR_REFUSALS`), for
 * the one place the console must say it before the module has: a factor the status read reports as
 * locked. The answer carries no unlock time, so the sentence is the module's as is (#8656 Q3).
 */
export const FACTOR_LOCKED_SENTENCE = "Too many wrong codes. Try again in 15 minutes.";

/** The refusal code for a wrong or reused code. */
export const INVALID_CODE = "INVALID_CODE";

/** The refusal code for a set-up that has to start again. */
export const NO_PENDING_ENROLMENT = "NO_PENDING_ENROLMENT";

/** The leave-without-saving question, asked before the recovery codes are dismissed unsaved. */
export const LEAVE_CODES_TITLE = "Leave without saving your recovery codes?";

/** What it says. */
export const LEAVE_CODES_DESCRIPTION = "You will not see them again.";

/** The kinds of browser failure a passkey ceremony can end in. */
export type PasskeyFailure = "cancelled" | "unsupported" | "already-added" | "second-factor-required" | "other";

/**
 * What a failed passkey call means, from the error better-auth's passkey client answers: its `code`
 * (`ERROR_CEREMONY_ABORTED`, `AUTH_CANCELLED`, the WebAuthn error codes, or the module's
 * `SECOND_FACTOR_REQUIRED`).
 */
export function passkeyFailureOf(error: { code?: string; message?: string } | null | undefined): PasskeyFailure {
	const code = error?.code ?? "";
	if (code === SECOND_FACTOR_REQUIRED) return "second-factor-required";
	if (code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED" || code === "PREVIOUSLY_REGISTERED") return "already-added";
	if (
		code === "ERROR_CEREMONY_ABORTED" ||
		code === "AUTH_CANCELLED" ||
		code === "REGISTRATION_CANCELLED" ||
		code === "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY"
	) {
		return "cancelled";
	}
	if (code === "ERROR_INVALID_DOMAIN" || code === "ERROR_INVALID_RP_ID") return "unsupported";
	return "other";
}

/** Whether this browser can run a WebAuthn ceremony at all. */
export function passkeysSupported(): boolean {
	return typeof window !== "undefined" && typeof window.PublicKeyCredential === "function";
}

/**
 * A name for a new passkey, from this browser and device ("Chrome on macOS"), so the list can tell
 * keys apart. The person can change it before they continue.
 */
export function defaultPasskeyName(userAgent: string): string {
	const browser = /Edg\//.test(userAgent)
		? "Edge"
		: /Firefox\//.test(userAgent)
			? "Firefox"
			: /Chrome\//.test(userAgent)
				? "Chrome"
				: /Safari\//.test(userAgent)
					? "Safari"
					: "Browser";
	const device = /iPhone|iPad/.test(userAgent)
		? "iOS"
		: /Android/.test(userAgent)
			? "Android"
			: /Mac OS X|Macintosh/.test(userAgent)
				? "macOS"
				: /Windows/.test(userAgent)
					? "Windows"
					: /Linux/.test(userAgent)
						? "Linux"
						: null;
	return device ? `${browser} on ${device}` : browser;
}

/** The secret of an authenticator app, grouped in fours as an app's manual entry shows it. */
export function groupedSecret(secret: string): string {
	return (secret.replace(/\s+/g, "").match(/.{1,4}/g) ?? []).join(" ");
}

/**
 * The recovery codes as the downloaded `.txt` holds them: a line saying what they are, then one code
 * per line. Built in the browser; nothing is uploaded.
 */
export function recoveryCodesText(codes: readonly string[], email: string): string {
	return [`Alethia recovery codes for ${email}`, "Each code works once.", "", ...codes, ""].join("\n");
}

/** The downloaded file's name, from the local part of the address. */
export function recoveryCodesFileName(email: string): string {
	const local = slugifyOrEmpty(email.split("@")[0] ?? "");
	return local ? `alethia-recovery-codes-${local}.txt` : "alethia-recovery-codes.txt";
}

/** "8 unused codes" / "1 unused recovery code", for the confirms' sentences. */
export function unusedCodesPhrase(n: number, recovery: boolean): string {
	return `${n} unused ${recovery ? "recovery " : ""}code${n === 1 ? "" : "s"}`;
}

/** The toast after a recovery code was used to prove a factor. */
export function recoveryCodeUsedMessage(left: number): { title: string; description?: string } {
	const title = `Recovery code used. ${left} left.`;
	return left <= RECOVERY_CODES_LOW ? { title, description: "Regenerate them in Account settings." } : { title };
}

/** A passkey's kind, as its row says it. */
export function passkeyKindLabel(deviceType: string): string {
	return deviceType === "multiDevice" ? "synced passkey" : "this device only";
}
