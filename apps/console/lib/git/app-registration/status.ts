// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What a person may know about this instance's GitHub App setup (GIT-G8, #6882): the one read the
// GitHub connector's setup states, the setup sheet and `alethia github app status` print.
//
// WHO SEES WHAT (the canvas's member view):
//   - everyone signed in: the deployment, whether the App exists and its public identity (name, slug,
//     owner, app id), and — while there is none — the instance admins' emails, so they know whom to ask;
//   - instance admins also: the webhook's state, who created the App, the setup in progress (who
//     started it, for which owner and name, until when), and the URLs GitHub is told about.
// Nothing here is a secret: no key, no webhook secret, no client secret, no state token.

import { inArray } from "drizzle-orm";
import { deploymentMode } from "@/lib/billing/config";
import { getServiceDb } from "@/lib/db";
import { user } from "@/lib/db/schema";
import { GITHUB_APP_PATHS, type GitHubAppManifestRefusal } from "@/lib/git/github-app/manifest";
import { instanceAdminEmails, isInstanceAdmin } from "./instance-admins";
import { CONSOLE_ORIGIN_ENV, selfHostedManifest } from "./origin";
import { readOpenRegistrationState } from "./state";
import { appSettingsUrl, readRegistrationSummary } from "./store";
import { storedWebhookState, type WebhookState } from "./webhook-check";

/** A person as the sheet names them: their handle when they have one, else their name or email. */
export interface PersonLabel {
	id: string;
	label: string;
}

/** The setup status. */
export interface GitHubAppSetupStatus {
	deployment: "hosted" | "self_hosted";
	viewerIsAdmin: boolean;
	/** The instance admins' emails; given only while there is no App. */
	instanceAdmins: string[];
	/** Whether this console's address can carry an App; admins only. */
	address:
		| { ok: true; origin: string; webhookUrl: string; installCallbackUrl: string; registrationCallbackUrl: string }
		| { ok: false; reason: GitHubAppManifestRefusal; address: string; setting: string }
		| null;
	registration: {
		name: string;
		slug: string;
		appId: string;
		ownerLogin: string | null;
		ownerType: "organization" | "user" | null;
		createdAt: string;
		/** Admins only. */
		createdBy: PersonLabel | null;
		/** The App's settings page on GitHub; admins only. */
		settingsUrl: string | null;
		/** Admins only. */
		webhook: WebhookState | null;
	} | null;
	/** The newest setup in progress; admins only. */
	pending: {
		startedBy: PersonLabel;
		startedByViewer: boolean;
		ownerType: "organization" | "user";
		ownerLogin: string | null;
		appName: string;
		startedAt: string;
		expiresAt: string;
	} | null;
}

/** Labels for a set of user ids, on the service role. */
async function personLabels(ids: string[]): Promise<Map<string, PersonLabel>> {
	const out = new Map<string, PersonLabel>();
	if (ids.length === 0) return out;
	const rows = await getServiceDb()
		.select({ id: user.id, username: user.username, name: user.name, email: user.email })
		.from(user)
		.where(inArray(user.id, ids));
	for (const r of rows) out.set(r.id, { id: r.id, label: r.username ? `@${r.username}` : r.name || r.email });
	return out;
}

/** The label of one user id, falling back to "an instance admin" for a deleted user. */
function labelOf(labels: Map<string, PersonLabel>, id: string): PersonLabel {
	return labels.get(id) ?? { id, label: "an instance admin" };
}

/** Reads the status for the person `viewerUserId`. */
export async function readGitHubAppSetupStatus(
	viewerUserId: string,
	deps: { isAdmin?: (userId: string) => Promise<boolean>; now?: Date } = {},
): Promise<GitHubAppSetupStatus> {
	if (deploymentMode() === "hosted") {
		return { deployment: "hosted", viewerIsAdmin: false, instanceAdmins: [], address: null, registration: null, pending: null };
	}
	const [viewerIsAdmin, registration] = await Promise.all([
		(deps.isAdmin ?? isInstanceAdmin)(viewerUserId),
		readRegistrationSummary(),
	]);
	const pendingRow = viewerIsAdmin && !registration ? await readOpenRegistrationState(deps.now ?? new Date()) : null;
	const labels = await personLabels(
		[registration?.created_by, pendingRow?.started_by].filter((v): v is string => typeof v === "string"),
	);

	let address: GitHubAppSetupStatus["address"] = null;
	if (viewerIsAdmin) {
		const built = selfHostedManifest(undefined);
		address = built.ok
			? {
					ok: true,
					origin: built.origin,
					webhookUrl: built.manifest.hook_attributes.url,
					installCallbackUrl: built.manifest.callback_urls[0] ?? new URL(GITHUB_APP_PATHS.installCallback, built.origin).toString(),
					registrationCallbackUrl: built.manifest.redirect_url,
				}
			: { ok: false, reason: built.reason, address: built.address, setting: CONSOLE_ORIGIN_ENV };
	}

	return {
		deployment: "self_hosted",
		viewerIsAdmin,
		instanceAdmins: registration ? [] : instanceAdminEmails(),
		address,
		registration: registration
			? {
					name: registration.name ?? registration.slug,
					slug: registration.slug,
					appId: registration.app_id,
					ownerLogin: registration.owner_login,
					ownerType: registration.owner_type,
					createdAt: registration.created_at.toISOString(),
					createdBy: viewerIsAdmin ? labelOf(labels, registration.created_by) : null,
					settingsUrl: viewerIsAdmin
						? appSettingsUrl({ slug: registration.slug, ownerLogin: registration.owner_login, ownerType: registration.owner_type })
						: null,
					webhook: viewerIsAdmin ? await storedWebhookState(registration.id) : null,
				}
			: null,
		pending: pendingRow
			? {
					startedBy: labelOf(labels, pendingRow.started_by),
					startedByViewer: pendingRow.started_by === viewerUserId,
					ownerType: pendingRow.owner_type,
					ownerLogin: pendingRow.owner_login,
					appName: pendingRow.app_name,
					startedAt: pendingRow.created_at.toISOString(),
					expiresAt: pendingRow.expires_at.toISOString(),
				}
			: null,
	};
}
