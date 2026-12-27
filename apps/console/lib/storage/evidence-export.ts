// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Where a prepared Evidence export lives for its 24 hours (S10).
//
// The object key is `<org id>/<user id>/<expiry epoch seconds>-<uuid>.zip`. The download route never
// takes a key from the request: it takes only the `<epoch>-<uuid>` token and rebuilds the key from
// the signed-in session's org and user, so a bundle can be fetched only by the person who prepared
// it, in the org it was prepared in — a token copied to someone else opens nothing.

/** The bucket prepared bundles are kept in. */
export const EVIDENCE_EXPORT_BUCKET = "evidence-exports";

/** How long a prepared bundle can be downloaded. */
export const EVIDENCE_EXPORT_TTL_MS = 24 * 60 * 60 * 1000;

/** The shape of a token: the expiry in epoch seconds, a dash, a v4 uuid. */
const TOKEN = /^(\d{10})-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;

/** The token's expiry in ms, or null when the token is not one. */
export function exportTokenExpiry(token: string): number | null {
	const m = TOKEN.exec(token);
	return m ? Number(m[1]) * 1000 : null;
}

/** A new token for a bundle that expires at `expiresAt`. */
export function newExportToken(expiresAt: Date, uuid: string): string {
	return `${Math.floor(expiresAt.getTime() / 1000)}-${uuid}`;
}

/** The object key of `token` for `orgId`'s `userId`. */
export function exportObjectKey(orgId: string, userId: string, token: string): string {
	return `${orgId}/${userId}/${token}.zip`;
}
