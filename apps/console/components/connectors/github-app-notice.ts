// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What a person reads when the GitHub App install returns them to the console (GIT-G3 canvas,
// "Install callback · return and notices"). The callback (app/api/git/github/callback/route.ts)
// redirects to where the install started with `?github_app=<outcome>`; the page that lands reads the
// param ONCE, shows one of these as a toast and removes the param, as `?connect=` does.
//
// Pure and client-safe. The outcome is read from the URL, so it is untrusted: anything that is not one
// of the callback's own outcomes is ignored rather than shown.

import type { InstallCallbackOutcome } from "@/lib/git/github-app/install-callback";

/** The query parameter the install callback returns with. */
export const GITHUB_APP_PARAM = "github_app";

/** Every value the callback can return with: its outcomes, plus the route's own `forbidden`. */
const OUTCOMES = [
	"bound",
	"pending_owner",
	"state_invalid",
	"bad_request",
	"not_configured",
	"user_not_verified",
	"installation_not_visible",
	"bound_to_another_org",
	"unsupported_account",
	"github_unavailable",
	"forbidden",
] as const satisfies readonly (InstallCallbackOutcome | "forbidden")[];

/** A value of `?github_app=`. */
export type GitHubAppReturn = (typeof OUTCOMES)[number];

/** The outcome a `?github_app=` value names, or null for anything else (absent, edited, unknown). */
export function parseGitHubAppReturn(value: string | null): GitHubAppReturn | null {
	return OUTCOMES.find((o) => o === value) ?? null;
}

/**
 * One notice: its tone (which toast it is), the sentence the console wrote for the outcome (never
 * anything GitHub sent), and whether "Try again" is offered.
 */
export interface GitHubAppNotice {
	tone: "success" | "info" | "error";
	sentence: string;
	/** True only when trying the same install again may work (GitHub could not be reached). */
	retry: boolean;
}

/**
 * The notice for one outcome. `accountLogin` is the GitHub account the board now shows the App on
 * (or the request on), when it is known; `orgName` is the Alethia organization, for `forbidden`.
 */
export function githubAppNotice(
	outcome: GitHubAppReturn,
	context: { accountLogin?: string | null; orgName: string },
): GitHubAppNotice {
	const on = context.accountLogin ? ` on ${context.accountLogin}` : "";
	switch (outcome) {
		case "bound":
			return { tone: "success", sentence: `The Alethia app is installed${on}.`, retry: false };
		case "pending_owner":
			return {
				tone: "info",
				sentence: context.accountLogin
					? `Sent to ${context.accountLogin}'s owners. The GitHub card says when they approve.`
					: "Sent to the organization's owners. The GitHub card says when they approve.",
				retry: false,
			};
		case "state_invalid":
			return {
				tone: "error",
				sentence: "That install link expired or was started by someone else. Start it again from Install app.",
				retry: false,
			};
		case "bad_request":
			return { tone: "error", sentence: "GitHub didn't send back what Alethia needs. Start the install again.", retry: false };
		case "user_not_verified":
			return { tone: "error", sentence: "GitHub didn't confirm who you are. Start the install again.", retry: false };
		case "installation_not_visible":
			return {
				tone: "error",
				sentence:
					"Your GitHub account can't see that installation. Sign in to GitHub as a member of the organization and try again.",
				retry: false,
			};
		case "bound_to_another_org":
			return {
				tone: "error",
				sentence:
					"That installation already belongs to another Alethia organization. Install on a different GitHub account.",
				retry: false,
			};
		case "unsupported_account":
			return {
				tone: "error",
				sentence: "The app works on GitHub organizations and personal accounts, not enterprise accounts.",
				retry: false,
			};
		case "not_configured":
			return {
				tone: "error",
				sentence: "This instance has no GitHub app yet. An instance admin creates it from the GitHub connector.",
				retry: false,
			};
		case "github_unavailable":
			return { tone: "error", sentence: "GitHub couldn't be reached. Try again in a minute.", retry: true };
		case "forbidden":
			return {
				tone: "error",
				sentence: `You can't add connections in ${context.orgName}. Someone who manages connectors can install it.`,
				retry: false,
			};
	}
}
