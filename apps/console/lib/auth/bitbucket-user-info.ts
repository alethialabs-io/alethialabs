// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Who a Bitbucket access token belongs to, in the shape Better Auth's generic OAuth plugin reads.
//
// Without this, connecting Bitbucket could never work (production, 2026-12-25). The plugin's default
// user-info fetch (better-auth 1.7.25, dist/plugins/generic-oauth/index.mjs `fetchUserInfo`) GETs
// the `userInfoUrl` and passes the body on as the profile. For a plain OAuth provider the account's
// identity is then `profile.id` (same file, `accountSubject`: `if (!isOidc) return
// genericProfile.id ?? ""`). Bitbucket's `GET /2.0/user` has NO `id`. It identifies a user by `uuid`
// (and the Atlassian `account_id`). So the subject was "", `resolveOAuthAccountKey`
// (dist/oauth2/account-key.mjs) threw OAUTH_ACCOUNT_SUBJECT_INVALID, `exchangeOAuthCallback`
// (dist/oauth2/callback.mjs) answered `unable_to_get_user_info`, and the callback redirected to the
// error page. No account row was written, so the connector stayed "Not connected". GitLab's
// `/api/v4/user` does carry `id`, which is why the same flow worked there.
//
// `/2.0/user` carries no email either. The address is at `/2.0/user/emails`. A link does not need
// one, because the console sets `accountLinking.allowDifferentEmails` and trusts Bitbucket. But a
// sign-in with Bitbucket does (`email_not_found` otherwise), and the address is what the account
// shows. So it is read when the token allows and left out when it does not. Bitbucket answers 403
// there when the consumer was not granted the email permission, and that must not turn a working
// link into a failed one.

/** Bitbucket's REST API root. */
const BITBUCKET_API = "https://api.bitbucket.org/2.0";

/**
 * The profile handed to Better Auth: Bitbucket's own fields (so `accountSubject` and
 * `mapProfileToUser` can read `uuid` and `username`) plus the normalised user fields.
 */
export type BitbucketUserInfo = {
	uuid: string;
	account_id?: string;
	username?: string;
	nickname?: string;
	name?: string;
	email?: string;
	emailVerified: boolean;
	image?: string;
	[key: string]: unknown;
};

/** One row of `GET /2.0/user/emails`. */
interface BitbucketEmailRow {
	email: string;
	isPrimary: boolean;
	isConfirmed: boolean;
}

/** Reads `key` of `value` as a string, or undefined. */
function stringField(value: unknown, key: string): string | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const field: unknown = Reflect.get(value, key);
	return typeof field === "string" && field.length > 0 ? field : undefined;
}

/** Reads `key` of `value` as a boolean (false when absent). */
function booleanField(value: unknown, key: string): boolean {
	if (typeof value !== "object" || value === null) return false;
	return Reflect.get(value, key) === true;
}

/** The avatar URL of a `/2.0/user` body (`links.avatar.href`). */
function avatarOf(profile: unknown): string | undefined {
	if (typeof profile !== "object" || profile === null) return undefined;
	const links: unknown = Reflect.get(profile, "links");
	if (typeof links !== "object" || links === null) return undefined;
	return stringField(Reflect.get(links, "avatar"), "href");
}

/** GETs `path` under the Bitbucket API with `accessToken`; null on any non-2xx or bad JSON. */
async function getJson(path: string, accessToken: string): Promise<unknown> {
	const res = await fetch(`${BITBUCKET_API}${path}`, {
		headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
	});
	if (!res.ok) return null;
	try {
		const body: unknown = await res.json();
		return body;
	} catch {
		return null;
	}
}

/** The rows of a `/2.0/user/emails` page, skipping malformed ones. */
function emailRowsOf(page: unknown): BitbucketEmailRow[] {
	if (typeof page !== "object" || page === null) return [];
	const values: unknown = Reflect.get(page, "values");
	if (!Array.isArray(values)) return [];
	const rows: BitbucketEmailRow[] = [];
	for (const row of values) {
		const email = stringField(row, "email");
		if (!email) continue;
		rows.push({ email, isPrimary: booleanField(row, "is_primary"), isConfirmed: booleanField(row, "is_confirmed") });
	}
	return rows;
}

/**
 * The address to record: the primary one if confirmed, else any confirmed one, else the primary
 * one unverified. Undefined when the list is empty.
 */
export function pickBitbucketEmail(rows: BitbucketEmailRow[]): { email: string; verified: boolean } | undefined {
	const primary = rows.find((r) => r.isPrimary);
	if (primary?.isConfirmed) return { email: primary.email, verified: true };
	const confirmed = rows.find((r) => r.isConfirmed);
	if (confirmed) return { email: confirmed.email, verified: true };
	if (primary) return { email: primary.email, verified: false };
	return undefined;
}

/**
 * Reads the Bitbucket user behind `accessToken`: `GET /2.0/user` for the identity, then
 * `GET /2.0/user/emails` for the address. Null (which Better Auth reports as
 * `unable_to_get_user_info`) only when the identity itself cannot be read; a missing address is not
 * a failure.
 */
export async function getBitbucketUserInfo(accessToken: string | undefined): Promise<BitbucketUserInfo | null> {
	if (!accessToken) return null;
	const profile = await getJson("/user", accessToken);
	const uuid = stringField(profile, "uuid");
	if (!uuid) return null;
	const picked = pickBitbucketEmail(emailRowsOf(await getJson("/user/emails", accessToken)));
	return {
		uuid,
		account_id: stringField(profile, "account_id"),
		username: stringField(profile, "username"),
		nickname: stringField(profile, "nickname"),
		name: stringField(profile, "display_name") ?? stringField(profile, "username"),
		email: picked?.email,
		emailVerified: picked?.verified ?? false,
		image: avatarOf(profile),
	};
}

/**
 * The account subject of a Bitbucket profile: its `uuid` (`{…}`), Bitbucket's immutable user id.
 * Throws when it is absent, which Better Auth turns into `unable_to_get_user_info`.
 */
export function bitbucketAccountSubject(profile: unknown): string {
	const uuid = stringField(profile, "uuid");
	if (!uuid) throw new Error("Bitbucket profile has no uuid");
	return uuid;
}
