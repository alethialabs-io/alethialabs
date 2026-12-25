// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The cursor `list_resources` pages with. Opaque, for the reason the console's keyset codec gives
// (lib/queries/keyset.ts): a client that can read a cursor will start building one, and then the
// server can never change what it carries. It is an envelope around the list's own position, bound to
// the kind it was minted for, so a job cursor handed to the project list is refused rather than
// misread:
//
//   - jobs, which grow without bound, page in the database: the position is the console's keyset
//     cursor over (created_at truncated to ms, id), the same one the jobs page uses (lib/queries/jobs.ts);
//   - the other kinds are bounded per organization (projects, runners, clusters, connectors, cloud
//     identities) and are read whole through the in-app tools; the position is the key of the last
//     item returned, and the next page is the items after it in the list's own order.
//
// A cursor that does not decode, or names another kind, is a refusal, never "start over": a silent
// restart re-shows items the caller has already read and looks exactly like a working list.

/** Envelope version. Changing what a position carries bumps it, which refuses every cursor in flight. */
const LIST_CURSOR_VERSION = "l1";

/** Mints the cursor of `position` in the list of `kind`. */
export function encodeListCursor(kind: string, position: string): string {
	return Buffer.from(JSON.stringify([LIST_CURSOR_VERSION, kind, position]), "utf8").toString("base64url");
}

/** The position `raw` carries for the list of `kind`, or null when it is not a cursor minted for it. */
export function decodeListCursor(raw: string, kind: string): string | null {
	if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
	} catch {
		return null;
	}
	if (!Array.isArray(parsed) || parsed.length !== 3) return null;
	const [version, cursorKind, position] = parsed;
	if (version !== LIST_CURSOR_VERSION || cursorKind !== kind) return null;
	return typeof position === "string" && position.length > 0 ? position : null;
}

/** One page of a list read whole: the items after `position` in order, and the cursor of the next page. */
export function seekPage<T>(
	kind: string,
	items: readonly T[],
	keyOf: (item: T) => string,
	position: string | undefined,
	limit: number,
): { items: T[]; next: string | null } | { stale: true } {
	let start = 0;
	if (position !== undefined) {
		const at = items.findIndex((item) => keyOf(item) === position);
		if (at === -1) return { stale: true };
		start = at + 1;
	}
	const page = items.slice(start, start + limit);
	const last = page.at(-1);
	const more = start + limit < items.length;
	return { items: page, next: more && last !== undefined ? encodeListCursor(kind, keyOf(last)) : null };
}
