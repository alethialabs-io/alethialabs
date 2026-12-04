// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words of the self-hosted GitHub App setup (GIT-G8 canvas, "Back from GitHub", "blocked" and
// "webhook not reached" boards). Pure and client-safe, so the sheet and its tests read one table.
//
// Every value read from the address (`?github_app_registration=`, `?discarded_app=`) is untrusted:
// an unknown outcome is dropped, and a discarded App's slug is shown only in the shape GitHub gives
// slugs, so the sentence cannot be made to say something the callback did not.

import type { RegistrationOutcome } from "@/lib/git/app-registration/callback";
import type { WebhookFailureReason, WebhookState } from "@/lib/git/app-registration/webhook-check";
import type { GitHubAppManifestRefusal } from "@/lib/git/github-app/manifest";

/** The query parameter the registration callback returns with. */
export const REGISTRATION_PARAM = "github_app_registration";

/** The query parameter naming an App GitHub created that this instance did not keep. */
export const DISCARDED_APP_PARAM = "discarded_app";

const OUTCOMES = [
	"created",
	"state_expired",
	"state_used",
	"state_invalid",
	"not_admin",
	"already_registered",
	"exchange_failed",
	"bad_request",
] as const satisfies readonly RegistrationOutcome[];

/** The outcome a `?github_app_registration=` value names, or null for anything else. */
export function parseRegistrationOutcome(value: string | null): RegistrationOutcome | null {
	return OUTCOMES.find((o) => o === value) ?? null;
}

/** A GitHub App slug as GitHub writes one. */
const APP_SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;

/** A discarded App's slug from the address, or null when it is absent or not slug-shaped. */
export function parseDiscardedApp(value: string | null): string | null {
	return value && APP_SLUG.test(value) ? value : null;
}

/** One sentence for one outcome, and whether it is good news. */
export function registrationOutcomeSentence(
	outcome: RegistrationOutcome,
	context: { appName?: string | null; existingName?: string | null; existingBy?: string | null; discarded?: string | null },
): { tone: "success" | "error"; sentence: string } {
	switch (outcome) {
		case "created":
			return {
				tone: "success",
				sentence: `Created ${context.appName ?? "the App"} on GitHub. Checking that GitHub can reach this instance…`,
			};
		case "state_expired":
			return {
				tone: "error",
				sentence:
					"That setup link expired. Nothing was saved here. If GitHub created an App, delete it in its settings on GitHub, then start over.",
			};
		case "state_used":
			return { tone: "success", sentence: "This setup already finished." };
		case "state_invalid":
			return { tone: "error", sentence: "This setup link isn't yours or isn't valid. Start the setup from here." };
		case "not_admin":
			return {
				tone: "error",
				sentence: "Only an instance admin can finish this. Nothing was saved. If GitHub created an App, delete it in its settings on GitHub.",
			};
		case "already_registered": {
			const existing = context.existingName
				? `This instance already has a GitHub App, ${context.existingName}${context.existingBy ? `, created by ${context.existingBy}` : ""}.`
				: "This instance already has a GitHub App.";
			const discarded = context.discarded
				? ` The App you just created, ${context.discarded}, was not saved: delete it on GitHub.`
				: " The App you just created was not saved: delete it on GitHub.";
			return { tone: "error", sentence: existing + discarded };
		}
		case "exchange_failed":
			return {
				tone: "error",
				sentence:
					"GitHub didn't hand over the App's keys. If the App exists on GitHub, delete it and start over; if GitHub is down, try again later.",
			};
		case "bad_request":
			return { tone: "error", sentence: "That address is only for coming back from GitHub. Start the setup from here." };
	}
}

/** Why this instance's address cannot carry an App, and the fix, naming the setting. */
export function addressProblem(
	reason: GitHubAppManifestRefusal,
	address: string,
	setting: string,
): { problem: string; fix: string } {
	switch (reason) {
		case "not_https":
			return {
				problem: `This instance's address is ${address}. GitHub only sends webhooks to an https:// address.`,
				fix: `Serve the console over https on a public name, set ${setting} to it, and restart. Then come back here.`,
			};
		case "not_an_origin":
			return {
				problem: `This instance's address has a path, a query or credentials in it (${address}). The App needs the bare address the console is served at.`,
				fix: `Set ${setting} to the bare https:// address, and restart.`,
			};
		case "invalid_url":
			return {
				problem: "This instance has no public address set.",
				fix: `Set ${setting} and restart.`,
			};
	}
}

/** The sentence and the fix for a webhook that GitHub could not deliver. */
export function webhookFailureSentence(reason: WebhookFailureReason, webhookUrl: string): { problem: string; fix: string } {
	switch (reason) {
		case "unreachable":
			return {
				problem: `GitHub tried ${webhookUrl} and got no answer.`,
				fix: 'Most often the console is on a private network or behind a firewall that blocks GitHub. Allow GitHub\'s webhook addresses (api.github.com/meta, "hooks"), then check again.',
			};
		case "signature_rejected":
			return {
				problem: "GitHub reached the instance, but the delivery's signature was refused.",
				fix: "A proxy in front of the console may be stripping the signature header, or another instance answers at this address with a different secret.",
			};
		case "refused":
			return {
				problem: "GitHub reached the address, but something in front of the console refused the delivery (403).",
				fix: "Allow POST requests from GitHub to the webhook address through your proxy or firewall.",
			};
		case "not_found":
			return {
				problem: "GitHub reached the address, but it does not serve this console's webhook (404).",
				fix: "Check that the public address routes /api/webhooks/github to the console.",
			};
		case "server_error":
			return { problem: "The instance failed while handling the delivery.", fix: "See the console log." };
		case "answered_elsewhere":
			return {
				problem: "Something at the webhook address answered, but this console never received the delivery.",
				fix: "Another service or instance may be answering at this address. Check where the public address points.",
			};
		case "unexpected":
			return { problem: "GitHub got an unexpected answer from the webhook address.", fix: "Check where the public address points, then check again." };
	}
}

/** The short label for a webhook state, as the card and the sheet print it. */
export function webhookLabel(webhook: WebhookState | null): string {
	if (!webhook) return "Webhook not checked";
	switch (webhook.state) {
		case "verified":
			return "Webhook verified";
		case "failed":
			return "Webhook not reached";
		case "pending":
			return "Webhook not verified yet";
		case "unknown":
			return webhook.reason === "github_unavailable" ? "GitHub couldn't be asked" : "No ping from GitHub yet";
	}
}

/** The message a member copies for the instance admins. */
export function adminRequestMessage(origin: string, orgSlug: string): string {
	const base = origin ? origin.replace(/\/+$/, "") : "";
	return `Please set up the GitHub App for our Alethia instance: ${base}/${orgSlug}/~/connectors?connect=github`;
}
