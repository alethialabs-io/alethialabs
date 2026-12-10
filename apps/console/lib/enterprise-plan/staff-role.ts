// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Staff roles on the platform Enterprise API (#8227, ruling of 2026-11-30): `admin` and `support`.
// Support reads leads, activations and organizations. Only an admin creates, resends, revokes or
// extends an activation, retries a Pro handover, stores an order form or changes a lead.
//
// WHERE THE ROLE COMES FROM. The acting staff member is the verified `email` of the Cloudflare Access
// token the staff app forwards (lib/auth/staff-access.ts). The Access application token carries the
// identity, not the identity provider's groups, so the role is read from configuration:
// `PLATFORM_ADMIN_EMAILS`, the same list the staff app authorizes its operators with, comma- or
// space-separated. A verified staff member on that list is `admin`; every other verified staff member
// is `support`. An unset or empty list makes NOBODY an admin: every mutation is refused until the list
// is set, which is the safe failure for a setting that was forgotten.
//
// THE THIRD ROLE, `inspector` (#9136; Наредба Н-18, чл. 52с, ал. 3), does not come from this list: it
// comes from an `inspector_grant` row (lib/inspector/grants.ts). Any non-admin email that has ever held
// a grant is an inspector, and an inspector reads the e-shop records and nothing else — the platform
// gate (lib/inspector/guard.ts `refuseInspector`) refuses it every other platform route, mutations
// first, before {@link staffRoleFor} is asked. So `staffRoleFor` answers `admin` or `support` only.

/** A staff member's role on the platform API. */
export type StaffRole = "admin" | "support" | "inspector";

/** The lower-cased addresses in a `PLATFORM_ADMIN_EMAILS` value. */
export function parseAdminEmails(raw: string | undefined): ReadonlySet<string> {
	const out = new Set<string>();
	for (const part of (raw ?? "").split(/[\s,;]+/)) {
		const email = part.trim().toLowerCase();
		if (email.includes("@")) out.add(email);
	}
	return out;
}

/** The role of the verified staff member `email`. */
export function staffRoleFor(email: string, raw: string | undefined = process.env.PLATFORM_ADMIN_EMAILS): Exclude<StaffRole, "inspector"> {
	return parseAdminEmails(raw).has(email.trim().toLowerCase()) ? "admin" : "support";
}
