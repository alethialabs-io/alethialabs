// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Starting (and re-opening) a self-hosted App setup (GIT-G8, #6882).
//
// The sheet's "Continue on GitHub" asks the start route for two things — the github.com URL to POST
// to (`gitHubAppRegistrationUrl`, carrying a fresh `state`) and the manifest JSON — and then submits a
// form to GitHub itself: GitHub's manifest flow takes the manifest as a POSTed form field named
// `manifest`, so the browser has to send it ("Registering a GitHub App from a manifest").
//
// Every check is made HERE, on the server, whatever the card showed: the deployment is self-hosted,
// the person is at the console in a browser session (not a CLI token or an agent — GitHub needs a
// person to click Create anyway), they are an instance admin, and the console's address can carry an
// App. Nothing is stored but the state row.

import { deploymentMode } from "@/lib/billing/config";
import type { Actor } from "@/lib/authz/types";
import { type GitHubAppManifestRefusal, gitHubAppRegistrationUrl } from "@/lib/git/github-app/manifest";
import { isInstanceAdmin } from "./instance-admins";
import { selfHostedManifest } from "./origin";
import {
	createRegistrationState,
	encodeRegistrationState,
	type RegistrationStart,
	readOpenRegistrationState,
	revokeOpenRegistrationStates,
	rowOwner,
} from "./state";
import { readRegistrationSummary } from "./store";

/** What the browser needs to continue on GitHub. Holds no secret: the state is bound to this person. */
export interface RegistrationLaunch {
	/** The github.com page the form is POSTed to, with `?state=` on it. */
	action: string;
	/** The manifest, JSON-encoded, as the form's `manifest` field. */
	manifest: string;
	/** When the state stops being accepted (ISO 8601). */
	expiresAt: string;
}

/** Why a start was refused. Each is an HTTP status in the route. */
export type StartRefusal =
	| { reason: "hosted" }
	| { reason: "not_a_session" }
	| { reason: "not_admin" }
	| { reason: "already_registered" }
	| { reason: "address_unusable"; refusal: GitHubAppManifestRefusal; address: string }
	| { reason: "invalid_owner" }
	| { reason: "no_setup_in_progress" };

/** The checks every start, re-open and cancel shares. Returns a refusal, or null when it may go on. */
async function gate(actor: Actor, isAdmin: (userId: string) => Promise<boolean>): Promise<StartRefusal | null> {
	if (deploymentMode() === "hosted") return { reason: "hosted" };
	if (actor.credential !== "session") return { reason: "not_a_session" };
	if (!(await isAdmin(actor.userId))) return { reason: "not_admin" };
	return null;
}

/** Builds the launch for a state row. */
function launchFor(
	row: Parameters<typeof rowOwner>[0] & { id: string; app_name: string; expires_at: Date },
): { ok: true; launch: RegistrationLaunch } | { ok: false; refusal: StartRefusal } {
	const manifest = selfHostedManifest(row.app_name);
	if (!manifest.ok) {
		return { ok: false, refusal: { reason: "address_unusable", refusal: manifest.reason, address: manifest.address } };
	}
	const action = gitHubAppRegistrationUrl(rowOwner(row), encodeRegistrationState(row.id));
	if (action === null) return { ok: false, refusal: { reason: "invalid_owner" } };
	return {
		ok: true,
		launch: { action, manifest: JSON.stringify(manifest.manifest), expiresAt: row.expires_at.toISOString() },
	};
}

/** Starts a setup for `actor`. */
export async function startRegistration(
	actor: Actor,
	start: RegistrationStart,
	isAdmin: (userId: string) => Promise<boolean> = isInstanceAdmin,
): Promise<{ ok: true; launch: RegistrationLaunch } | { ok: false; refusal: StartRefusal }> {
	const refused = await gate(actor, isAdmin);
	if (refused) return { ok: false, refusal: refused };
	if (await readRegistrationSummary()) return { ok: false, refusal: { reason: "already_registered" } };
	// Refuse an unusable address BEFORE writing a state: nothing could be done with it.
	const probe = selfHostedManifest(start.name);
	if (!probe.ok) return { ok: false, refusal: { reason: "address_unusable", refusal: probe.reason, address: probe.address } };
	// One setup in progress per person: starting again replaces their earlier one.
	await revokeOpenRegistrationStates(actor.userId);
	const row = await createRegistrationState(actor, start);
	return launchFor(row);
}

/** Re-opens the setup `actor` has in progress ("Open GitHub again"): the same state, the same link. */
export async function resumeRegistration(
	actor: Actor,
	isAdmin: (userId: string) => Promise<boolean> = isInstanceAdmin,
): Promise<{ ok: true; launch: RegistrationLaunch } | { ok: false; refusal: StartRefusal }> {
	const refused = await gate(actor, isAdmin);
	if (refused) return { ok: false, refusal: refused };
	const row = await readOpenRegistrationState(new Date(), actor.userId);
	if (!row) return { ok: false, refusal: { reason: "no_setup_in_progress" } };
	return launchFor(row);
}

/** Ends the setup `actor` has in progress ("Start over"). */
export async function cancelRegistration(
	actor: Actor,
	isAdmin: (userId: string) => Promise<boolean> = isInstanceAdmin,
): Promise<{ ok: true } | { ok: false; refusal: StartRefusal }> {
	const refused = await gate(actor, isAdmin);
	if (refused) return { ok: false, refusal: refused };
	await revokeOpenRegistrationStates(actor.userId);
	return { ok: true };
}

/** The HTTP status and the one sentence for a refusal. The sentence never echoes a secret. */
export function refusalResponse(refusal: StartRefusal): { status: number; error: string } {
	switch (refusal.reason) {
		case "hosted":
			return { status: 404, error: "Not found." };
		case "not_a_session":
			return { status: 403, error: "Create this instance's GitHub App from the console in a browser." };
		case "not_admin":
			return { status: 403, error: "Only an instance admin can create this instance's GitHub App." };
		case "already_registered":
			return { status: 409, error: "This instance already has a GitHub App." };
		case "address_unusable":
			return { status: 409, error: "This instance's address cannot receive GitHub webhooks." };
		case "invalid_owner":
			return { status: 400, error: "An organization name has only letters, numbers, - and _." };
		case "no_setup_in_progress":
			return { status: 404, error: "No setup is in progress. Start it again." };
	}
}
