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
import { createTranslator } from "next-intl";
import type { StatusTier } from "@repo/ui/status-badge";
import type { ScimAuthMode } from "@/lib/db/schema/enterprise-identity";
import { dateLocaleFor, type Locale } from "@/i18n/locales";
import bgScimCopy from "@/i18n/messages/bg/scim-copy.json";
import enScimCopy from "@/i18n/messages/en/scim-copy.json";
import type { ScimConnectionRow, ScimCredentialRow } from "@/lib/rpc/procedures/scim";

/**
 * This helper's words, per language: only its own namespace file, not the catalogue index or the whole
 * `access` namespace. Organization pages (members, teams, activity, approvals) import these helpers,
 * so whatever they import rides in those routes' first-load JS (R10, `apps/console/perf-budgets.yaml`).
 */
const SCIM_COPY: Readonly<Record<Locale, { scimCopy: typeof enScimCopy }>> = {
	en: { scimCopy: enScimCopy },
	bg: { scimCopy: bgScimCopy },
};

/** The SCIM copy's translator for one interface language. */
function copyIn(locale: Locale) {
	return createTranslator({ locale, messages: SCIM_COPY[locale], namespace: "scimCopy" });
}

/** A day in the interface language's date format. */
function day(iso: string, locale: Locale, style: "date" | "datetime" = "date"): string {
	return formatDate(iso, style, undefined, dateLocaleFor(locale));
}

/** The anchor of the SCIM section on the SSO page (the expiry email links here). */
export const SCIM_ANCHOR = "scim";

/** The URL param naming the connection whose sheet is open. */
export const SCIM_SELECTION_PARAM = "scim";

/** The section's one-line description, under its heading. */
export function sectionDescription(orgName: string, locale: Locale = "en"): string {
	return copyIn(locale)("sectionDescription", { org: orgName });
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
export function daysPhrase(days: number, locale: Locale = "en"): string {
	return copyIn(locale)("days", { count: days });
}

/** What each mode is called, as a label and as the one line under it in the setup sheet. */
export function modeText(mode: ScimAuthMode, locale: Locale = "en"): { label: string; short: string; description: string } {
	const t = copyIn(locale);
	return {
		label: t(`mode.${mode}.label`),
		short: t(`mode.${mode}.short`),
		description: t(`mode.${mode}.description`),
	};
}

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
export function formerMember(locale: Locale = "en"): string {
	return copyIn(locale)("formerMember");
}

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
export function credentialState(credential: ScimCredentialRow, now: number, locale: Locale = "en"): CredentialState {
	const t = copyIn(locale);
	if (credential.status === "revoked") return { label: t("cred.revoked"), tier: "disabled", live: false };
	if (credential.status === "decommissioned") return { label: t("cred.disconnected"), tier: "disabled", live: false };
	if (!credential.live) return { label: t("cred.expired"), tier: "idle", live: false };
	const days = daysUntil(credential.expiresAt, now);
	if (days <= EXPIRY_NOTICE_DAYS[0])
		return { label: t("cred.expiresIn", { days: daysPhrase(days, locale) }), tier: "caution", live: true };
	return { label: t("cred.live"), tier: "active", live: true };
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
	locale: Locale = "en",
): { label: string; tier: StatusTier } {
	const t = copyIn(locale);
	const state = expiryState(connection, now);
	if (state.kind === "stopped") return { label: t("badge.notProvisioning"), tier: "failed" };
	// A lapsed plan: the identity provider may still deactivate and remove members, never add one.
	if (!entitled) return { label: t("badge.offboardingOnly"), tier: "idle" };
	if (state.kind === "soon" || state.kind === "imminent")
		return { label: t("cred.expiresIn", { days: daysPhrase(state.days, locale) }), tier: "caution" };
	return { label: t("badge.provisioning"), tier: "active" };
}

/**
 * A connection row's date: when its live credential expires, or that the identity provider has not
 * used it yet (the moment after setup, before the admin turns provisioning on in the IdP).
 */
export function connectionDateLine(
	connection: Pick<ScimConnectionRow, "credentials">,
	locale: Locale = "en",
): string | null {
	const t = copyIn(locale);
	const live = liveCredentials(connection);
	if (live.length === 0) return null;
	if (live.every((credential) => credential.lastUsedAt === null)) return t("neverUsed");
	const ends = provisioningEndsAt(connection);
	return ends ? t("credentialExpires", { date: day(ends, locale) }) : null;
}

/** The sentences of a connection's expiry banner, or null when it needs none. */
export function expiryBanner(
	name: string,
	state: ExpiryState,
	locale: Locale = "en",
): { tone: "status" | "alert"; title: string; body: string } | null {
	const t = copyIn(locale);
	switch (state.kind) {
		case "ok":
			return null;
		case "soon":
			return {
				tone: "status",
				title: t("banner.soonTitle", { name, date: day(state.on, locale) }),
				body: t("banner.soonBody", { name }),
			};
		case "imminent":
			return {
				tone: "status",
				title: t("banner.imminentTitle", { name, days: daysPhrase(state.days, locale), date: day(state.on, locale) }),
				body: state.live === 1 ? t("banner.imminentOne") : t("banner.imminentMany"),
			};
		case "stopped":
			return {
				tone: "alert",
				title: state.expiredOn
					? t("banner.stoppedOn", { name, date: day(state.expiredOn, locale) })
					: t("banner.stoppedNone", { name }),
				body: t("banner.stoppedBody", { name }),
			};
	}
}

/**
 * The rotation hint under the credentials while two are live: whether the identity provider has
 * moved to the newer one yet, read from the two credentials' last use. Null unless two are live.
 */
export function rotationHint(
	name: string,
	credentials: readonly ScimCredentialRow[],
	locale: Locale = "en",
): { title: string; body: string } | null {
	const t = copyIn(locale);
	const live = credentials.filter((credential) => credential.live);
	if (live.length !== 2) return null;
	const [newer, older] = [...live].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
	if (!newer || !older) return null;
	if (newer.lastUsedAt === null) {
		return {
			title: t("rotation.unusedTitle", { name }),
			body: t("rotation.unusedBody", { name }),
		};
	}
	return {
		title: t("rotation.usingTitle", { name }),
		body: older.lastUsedAt
			? t("rotation.oldUsed", { when: day(older.lastUsedAt, locale, "datetime") })
			: t("rotation.oldNever"),
	};
}

/** How the events tab says what happened (the plugin's event types). */
export function eventLabel(type: string, locale: Locale = "en"): string {
	const t = copyIn(locale);
	switch (type) {
		case "connection.created":
			return t("event.created");
		case "credential.issued":
		case "credential.rotated":
			return t("event.issued");
		case "credential.revoked":
			return t("event.revoked");
		case "connection.decommissioning":
			return t("event.decommissioning");
		case "connection.decommissioned":
			return t("event.decommissioned");
		default:
			return type;
	}
}

/** "214 members", "1 member". */
export function membersPhrase(count: number, locale: Locale = "en"): string {
	return copyIn(locale)("members", { count });
}

/**
 * The consequences Disconnect's typed confirm lists (#8652 Q11 names how many members stay).
 */
export function consequencesOfDisconnecting(
	name: string,
	orgName: string,
	provisionedMembers: number,
	locale: Locale = "en",
): string[] {
	const t = copyIn(locale);
	return [
		t("disconnect.stops", { name }),
		provisionedMembers > 0
			? t("disconnect.stayCount", { members: membersPhrase(provisionedMembers, locale), name, org: orgName })
			: t("disconnect.stay", { name, org: orgName }),
		t("disconnect.jit", { org: orgName }),
		t("disconnect.final"),
	];
}
