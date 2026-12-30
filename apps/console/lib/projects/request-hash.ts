// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The digests a keyed console create is recorded and matched by (lib/projects/create.ts).
//
// A retry of a create must make one project, and a key sent again with a DIFFERENT request must be
// refused rather than answered as a retry. So a create stores two SHA-256 digests: the key, bound to
// the organization and the person, and the whole request, over a canonical JSON that does not depend
// on the order members were written in.

import "server-only";
import { createHash } from "node:crypto";

/** SHA-256 hex of a string. */
function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * `value` as JSON with every object's keys in sorted order and absent members dropped, so that two
 * requests that differ only in member order hash the same. Arrays keep their order: it is meaningful.
 */
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value)
			.filter(([, member]) => member !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`).join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

/** The SHA-256 hex of a create request, over its canonical JSON. */
export function createRequestHash(request: unknown): string {
	return sha256Hex(canonicalJson(request));
}

/**
 * The stored form of a key the console sent: bound to the organization and the person, so the same
 * key from anyone else, or in another organization, is another key.
 */
export function consoleCreateKey(orgId: string, userId: string, key: string): string {
	return sha256Hex(`console:${orgId}:${userId}:${key}`);
}
