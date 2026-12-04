// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the engine reads off a change before it records one: its digest (both the agent and the
// approver are shown the first 8 characters) and the fields in it named for a secret, which refuse
// the request. Pure, so both are unit tests.

import { createHash } from "node:crypto";
import { isSecretFieldName } from "@/lib/ai/mcp/identity/contract";
import type { AccessChangeJson } from "@/lib/db/schema/access-change";

/** `value` with every object's keys in sorted order, so equal changes serialise equally. */
function canonical(value: AccessChangeJson): AccessChangeJson {
	if (Array.isArray(value)) return value.map(canonical);
	if (value !== null && typeof value === "object") {
		const out: { [key: string]: AccessChangeJson } = {};
		for (const key of Object.keys(value).sort()) {
			const child = value[key];
			if (child !== undefined) out[key] = canonical(child);
		}
		return out;
	}
	return value;
}

/** SHA-256 hex of the change's canonical JSON, prefixed by its feature so two settings never share one. */
export function changeDigest(feature: string, change: AccessChangeJson): string {
	return createHash("sha256").update(`${feature}\n${JSON.stringify(canonical(change))}`).digest("hex");
}

/** The first 8 characters of a change digest, as both sides are shown it. */
export function digestPrefix(sha256: string): string {
	return sha256.slice(0, 8);
}

/** Every path in `change` whose field name reads as a secret (`audit.signing_secret`, `items.0.token`). */
export function secretFieldPaths(change: AccessChangeJson, at: string[] = []): string[] {
	if (Array.isArray(change)) return change.flatMap((item, i) => secretFieldPaths(item, [...at, String(i)]));
	if (change === null || typeof change !== "object") return [];
	const found: string[] = [];
	for (const [key, child] of Object.entries(change)) {
		const path = [...at, key];
		if (isSecretFieldName(key)) found.push(path.join("."));
		if (child !== undefined) found.push(...secretFieldPaths(child, path));
	}
	return found;
}
