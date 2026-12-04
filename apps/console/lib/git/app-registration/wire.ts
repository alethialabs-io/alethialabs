// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The shapes the App setup routes (app/api/git/app-registration/**) take and answer, as zod
// schemas, so the server's types and the sheet's parsing are one definition (GIT-G8, #6882).
//
// Client-safe: zod only. The sheet imports this file; it must never import the server modules
// beside it, which reach the database and the auth secret.

import { isOrgSlug } from "@repo/org-slug";
import { z } from "zod";

/** GitHub's limit on an App name ("Registering a GitHub App": at most 34 characters). */
export const GITHUB_APP_NAME_MAX = 34;

/** GitHub's limit on an account login. */
export const GITHUB_LOGIN_MAX = 39;

/**
 * An organization login as this flow accepts it: letters, digits, hyphens and underscores — the set
 * `gitHubAppRegistrationUrl` (manifest.ts) will put in a path. GitHub decides whether it exists.
 */
export const GITHUB_OWNER_LOGIN = /^[A-Za-z0-9_-]+$/;

/** What an admin chooses on step 1 (Owner and name). The start route's body and the sheet's form. */
export const registrationStartSchema = z.object({
	owner: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("personal") }),
		z.object({
			kind: z.literal("organization"),
			login: z
				.string()
				.trim()
				.min(1, "Name the GitHub organization.")
				.max(GITHUB_LOGIN_MAX, `A GitHub organization name has at most ${GITHUB_LOGIN_MAX} characters.`)
				.regex(GITHUB_OWNER_LOGIN, "An organization name has only letters, numbers, - and _."),
		}),
	]),
	name: z
		.string()
		.trim()
		.min(1, "Name the App.")
		.max(GITHUB_APP_NAME_MAX, `GitHub allows ${GITHUB_APP_NAME_MAX} characters.`),
	/** The org slug the setup is started from: where the callback returns. */
	orgSlug: z.string().refine((s) => isOrgSlug(s), "Not an organization."),
});

/** A validated start request. */
export type RegistrationStart = z.infer<typeof registrationStartSchema>;

/** What the browser needs to continue on GitHub. Holds no secret: the state is bound to its starter. */
export const registrationLaunchSchema = z.object({
	/** The github.com page the form is POSTed to, with `?state=` on it. */
	action: z.string().url(),
	/** The manifest, JSON-encoded, as the form's `manifest` field. */
	manifest: z.string(),
	/** When the state stops being accepted (ISO 8601). */
	expiresAt: z.string(),
});

/** One of {@link registrationLaunchSchema}. */
export type RegistrationLaunch = z.infer<typeof registrationLaunchSchema>;

/** Why GitHub's ping did not produce a receipt (webhook-check.ts maps a status code to one). */
export const webhookFailureReasonSchema = z.enum([
	/** No answer: a timeout or a refused connection — a private network or a firewall. */
	"unreachable",
	/** Answered 401: the signature was refused — a proxy stripping the header, or another secret. */
	"signature_rejected",
	/** Answered 403: something in front of the console refused it. */
	"refused",
	/** Answered 404: the address serves something, but not this console's webhook route. */
	"not_found",
	/** Answered 5xx: the console failed while handling it. */
	"server_error",
	/** Answered 2xx, yet no receipt was written here: another service answered at that address. */
	"answered_elsewhere",
	/** Any other answer. */
	"unexpected",
]);

/** One of {@link webhookFailureReasonSchema}. */
export type WebhookFailureReason = z.infer<typeof webhookFailureReasonSchema>;

/** The webhook's state, as the sheet and `alethia github app status` print it. */
export const webhookStateSchema = z.discriminatedUnion("state", [
	z.object({ state: z.literal("verified"), checkedAt: z.string() }),
	z.object({ state: z.literal("pending") }),
	z.object({
		state: z.literal("failed"),
		reason: webhookFailureReasonSchema,
		statusCode: z.number().int(),
		checkedAt: z.string(),
	}),
	z.object({ state: z.literal("unknown"), reason: z.enum(["github_unavailable", "no_ping"]) }),
]);

/** One of {@link webhookStateSchema}. */
export type WebhookState = z.infer<typeof webhookStateSchema>;

/** The `webhook-check` route's answer. */
export const webhookCheckSchema = z.object({ webhook: webhookStateSchema });

const personLabelSchema = z.object({ id: z.string(), label: z.string() });

/** A person as the sheet names them: their handle when they have one, else their name or email. */
export type PersonLabel = z.infer<typeof personLabelSchema>;

const accountType = z.enum(["organization", "user"]);

/** What a person may know about this instance's App setup (status.ts says who sees what). */
export const gitHubAppSetupStatusSchema = z.object({
	deployment: z.enum(["hosted", "self_hosted"]),
	viewerIsAdmin: z.boolean(),
	/** The instance admins' emails; given only while there is no App. */
	instanceAdmins: z.array(z.string()),
	/** Whether this console's address can carry an App; admins only. */
	address: z
		.discriminatedUnion("ok", [
			z.object({
				ok: z.literal(true),
				origin: z.string(),
				webhookUrl: z.string(),
				installCallbackUrl: z.string(),
				registrationCallbackUrl: z.string(),
			}),
			z.object({
				ok: z.literal(false),
				reason: z.enum(["invalid_url", "not_https", "not_an_origin"]),
				address: z.string(),
				setting: z.string(),
			}),
		])
		.nullable(),
	registration: z
		.object({
			name: z.string(),
			slug: z.string(),
			appId: z.string(),
			ownerLogin: z.string().nullable(),
			ownerType: accountType.nullable(),
			createdAt: z.string(),
			/** Admins only. */
			createdBy: personLabelSchema.nullable(),
			/** The App's settings page on GitHub; admins only. */
			settingsUrl: z.string().nullable(),
			/** Admins only. */
			webhook: webhookStateSchema.nullable(),
		})
		.nullable(),
	/** The newest setup in progress; admins only. */
	pending: z
		.object({
			startedBy: personLabelSchema,
			startedByViewer: z.boolean(),
			ownerType: accountType,
			ownerLogin: z.string().nullable(),
			appName: z.string(),
			startedAt: z.string(),
			expiresAt: z.string(),
		})
		.nullable(),
});

/** One of {@link gitHubAppSetupStatusSchema}. */
export type GitHubAppSetupStatus = z.infer<typeof gitHubAppSetupStatusSchema>;
