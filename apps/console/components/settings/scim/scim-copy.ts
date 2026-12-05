// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The SCIM section's words and the states they are decided from (EDN-E7-UI, #8652), as the
// signed-off design (management design/scim-2026-12-05) draws them. Pure functions of the read's
// answer and the time, so every state can be tested without a page.
//
// The refusals the server also says (the plan, the instance, two live credentials) are in
// lib/validations/scim.ts, which the actions, the CLI routes and this section share, so a disabled
// button and the refusal behind it read the same sentence.

import { formatDate } from "@repo/format";
import type { StatusTier } from "@repo/ui/status-badge";
import type { ScimAuthMode } from "@/lib/db/schema/enterprise-identity";
import type { ScimConnectionRow, ScimCredentialRow } from "@/lib/rpc/procedures/scim";

/** The anchor of the SCIM section on the SSO page (the expiry email links here). */
export const SCIM_ANCHOR = "scim";

/** The URL param naming the connection whose sheet is open. */
export const SCIM_SELECTION_PARAM = "scim";

/** The section's one-line description, under its heading. */
export function sectionDescription(orgName: string): string {
	return `Your identity provider adds, updates and removes ${orgName}'s members for you.`;
}

/**
 * How many days before a credential expires its owners are emailed, largest first. The same
 * thresholds as the expiry worker's (`EXPIRY_NOTICE_DAYS` in ee/src/scim/expiry.ts), so the page
 * starts warning on the day the first email goes out, and warns harder from the second.
 */
export const EXPIRY_NOTICE_DAYS = [30, 7] as const;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days from `now` until `iso`, rounded up; at least 1 while it is still in the future. */
export function daysUntil(iso: string, now: number): number {
	return Math.max(1, Math.ceil((Date.parse(iso) - now) / DAY_MS));
}

/** "1 day", "21 days". */
export function daysPhrase(days: number): string {
	return `${days} day${days === 1 ? "" : "s"}`;
}

/** What each mode is called, as a label and as the one line under it in the setup sheet. */
export const MODE_TEXT: Record<ScimAuthMode, { label: string; short: string; description: string }> = {
	bearer: {
		label: "Bearer token",
		short: "Bearer token",
		description: "Okta, OneLogin, JumpCloud, Google and most SCIM 2.0 providers. You paste one URL and one token.",
	},
	oauth: {
		label: "OAuth client credentials",
		short: "OAuth client",
		description:
			"The Alethia app in the Microsoft Entra ID gallery. You paste a tenant URL, a token endpoint, a client ID and a client secret.",
	},
};

/** How a sentence names a connection: its name, or its id for one made before names were stored. */
export function connectionLabel(connection: Pick<ScimConnectionRow, "name" | "connectionId">): string {
	return connection.name ?? connection.connectionId;
}

/** The last segment of a public id, as the credential columns show it: `…credential_Hk29fPz0aLwe`. */
export function shortId(id: string): string {
	const tail = id.replace(/^ba_scim_/, "");
	return `…${tail}`;
}

/** Who an event or a connection names when the person is gone. */
export const FORMER_MEMBER = "A former member";

/** The live credentials of a connection. */
export function liveCredentials(connection: Pick<ScimConnectionRow, "credentials">): ScimCredentialRow[] {
	return connection.credentials.filter((credential) => credential.live);
}

/** One credential's state, as its row's StatusBadge says it. */
export interface CredentialState {
	label: string;
	tier: StatusTier;
	/** A credential the identity provider can use now. */
	live: boolean;
}

/**
 * A credential's state: Live, "Expires in N days" from the first notice threshold, Expired, or
 * Revoked. An `active` credential past its expiry is expired: the read's `live` already says so.
 */
export function credentialState(credential: ScimCredentialRow, now: number): CredentialState {
	if (credential.status === "revoked") return { label: "Revoked", tier: "disabled", live: false };
	if (credential.status === "decommissioned") return { label: "Disconnected", tier: "disabled", live: false };
	if (!credential.live) return { label: "Expired", tier: "idle", live: false };
	const days = daysUntil(credential.expiresAt, now);
	if (days <= EXPIRY_NOTICE_DAYS[0]) return { label: `Expires in ${daysPhrase(days)}`, tier: "caution", live: true };
	return { label: "Live", tier: "active", live: true };
}

/**
 * When a connection stops provisioning: the LATEST expiry among its live credentials. A credential
 * that a newer live one already covers raises nothing — the rotation is done and the old one only
 * awaits its revoke. Null with no live credential.
 */
export function provisioningEndsAt(connection: Pick<ScimConnectionRow, "credentials">): string | null {
	let latest: string | null = null;
	for (const credential of liveCredentials(connection)) {
		if (latest === null || Date.parse(credential.expiresAt) > Date.parse(latest)) latest = credential.expiresAt;
	}
	return latest;
}

/** The expiry state a connection is in, which decides its row's badge and the section's banner. */
export type ExpiryState =
	| { kind: "ok" }
	/** Inside 30 days: the first email went out. */
	| { kind: "soon"; days: number; on: string }
	/** Inside 7 days: the second email. */
	| { kind: "imminent"; days: number; on: string; live: number }
	/** No live credential left while the connection is active: it cannot provision, and JIT stays off. */
	| { kind: "stopped"; expiredOn: string | null };

/** A connection's expiry state at `now`. */
export function expiryState(connection: Pick<ScimConnectionRow, "credentials">, now: number): ExpiryState {
	const ends = provisioningEndsAt(connection);
	if (ends === null) {
		// The newest expiry among the credentials that ran out, if any did (all revoked: none).
		let expiredOn: string | null = null;
		for (const credential of connection.credentials) {
			if (credential.status === "revoked" || credential.status === "decommissioned") continue;
			if (expiredOn === null || Date.parse(credential.expiresAt) > Date.parse(expiredOn)) expiredOn = credential.expiresAt;
		}
		return { kind: "stopped", expiredOn };
	}
	const days = daysUntil(ends, now);
	if (days <= EXPIRY_NOTICE_DAYS[1]) return { kind: "imminent", days, on: ends, live: liveCredentials(connection).length };
	if (days <= EXPIRY_NOTICE_DAYS[0]) return { kind: "soon", days, on: ends };
	return { kind: "ok" };
}

/** A connection row's StatusBadge: what it is doing for the organization now. */
export function connectionBadge(
	connection: Pick<ScimConnectionRow, "credentials">,
	now: number,
	entitled: boolean,
): { label: string; tier: StatusTier } {
	const state = expiryState(connection, now);
	if (state.kind === "stopped") return { label: "Not provisioning", tier: "failed" };
	// A lapsed plan: the identity provider may still deactivate and remove members, never add one.
	if (!entitled) return { label: "Offboarding only", tier: "idle" };
	if (state.kind === "soon" || state.kind === "imminent") return { label: `Expires in ${daysPhrase(state.days)}`, tier: "caution" };
	return { label: "Provisioning", tier: "active" };
}

/**
 * A connection row's date: when its live credential expires, or that the identity provider has not
 * used it yet (the moment after setup, before the admin turns provisioning on in the IdP).
 */
export function connectionDateLine(connection: Pick<ScimConnectionRow, "credentials">): string | null {
	const live = liveCredentials(connection);
	if (live.length === 0) return null;
	if (live.every((credential) => credential.lastUsedAt === null)) return "Never used";
	const ends = provisioningEndsAt(connection);
	return ends ? `Credential expires ${formatDate(ends)}` : null;
}

/** The sentences of a connection's expiry banner, or null when it needs none. */
export function expiryBanner(
	name: string,
	state: ExpiryState,
): { tone: "status" | "alert"; title: string; body: string } | null {
	switch (state.kind) {
		case "ok":
			return null;
		case "soon":
			return {
				tone: "status",
				title: `${name}'s credential expires on ${formatDate(state.on)}.`,
				body: `Issue a new credential, give it to ${name}, then revoke the old one.`,
			};
		case "imminent":
			return {
				tone: "status",
				title: `${name} stops provisioning in ${daysPhrase(state.days)}, on ${formatDate(state.on)}.`,
				body:
					state.live === 1
						? "Its only live credential expires then. Issue a new one now."
						: "Its live credentials expire by then. Issue a new one now.",
			};
		case "stopped":
			return {
				tone: "alert",
				title: state.expiredOn
					? `${name} can't provision members: its credential expired on ${formatDate(state.expiredOn)}.`
					: `${name} can't provision members: it has no live credential.`,
				body: `Signing in with SSO still won't add members while this connection exists. Issue a new credential to resume, or disconnect ${name} to bring back just-in-time provisioning.`,
			};
	}
}

/**
 * The rotation hint under the credentials while two are live: whether the identity provider has
 * moved to the newer one yet, read from the two credentials' last use. Null unless two are live.
 */
export function rotationHint(name: string, credentials: readonly ScimCredentialRow[]): { title: string; body: string } | null {
	const live = credentials.filter((credential) => credential.live);
	if (live.length !== 2) return null;
	const [newer, older] = [...live].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
	if (!newer || !older) return null;
	if (newer.lastUsedAt === null) {
		return {
			title: `${name} hasn't used the new credential yet.`,
			body: `Paste it into ${name}, then come back.`,
		};
	}
	return {
		title: `${name} is using the new credential.`,
		body: older.lastUsedAt
			? `The old one was last used ${formatDate(older.lastUsedAt, "datetime")}. Revoke it once its Last used stops moving.`
			: "The old one was never used. You can revoke it now.",
	};
}

/** How the events tab says what happened (the plugin's event types). */
export function eventLabel(type: string): string {
	switch (type) {
		case "connection.created":
			return "Connected, with its first credential";
		case "credential.issued":
		case "credential.rotated":
			return "Credential issued";
		case "credential.revoked":
			return "Credential revoked";
		case "connection.decommissioning":
			return "Disconnecting";
		case "connection.decommissioned":
			return "Disconnected";
		default:
			return type;
	}
}

/** "214 members", "1 member". */
export function membersPhrase(count: number): string {
	return `${count} member${count === 1 ? "" : "s"}`;
}

/**
 * The consequences Disconnect's typed confirm lists (#8652 Q11 names how many members stay).
 */
export function consequencesOfDisconnecting(name: string, orgName: string, provisionedMembers: number): string[] {
	return [
		`The connection and all its credentials stop working. ${name} can no longer add, change or remove members.`,
		provisionedMembers > 0
			? `The ${membersPhrase(provisionedMembers)} ${name} added stay in ${orgName}. You manage them by hand from now on.`
			: `Members ${name} added stay in ${orgName}. You manage them by hand from now on.`,
		`Signing in with SSO adds members again, if just-in-time provisioning is on for ${orgName}.`,
		"This can't be undone. To reconnect, set up SCIM again.",
	];
}
