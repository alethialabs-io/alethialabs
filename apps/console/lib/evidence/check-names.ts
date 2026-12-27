// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The ONE map from an elench control id to the plain-language check it is (Evidence build,
// 2026-12-26; direction C's names). Every place the console names a check — the chain, the Checks
// window, the exception window, the export's summary sheet — goes through `checkKey`, and the words
// live once in `evidence.checks.<key>` (en + bg). The ids are the catalog's
// (packages/core/verify/README.md, catalog elench-controls-0.6.x): a family per concern, one id per
// cloud. An id this map does not know keeps its own id as its name (`checkKey` returns null), so a
// control added to the catalog before it is added here is shown, never hidden.
//
// Client-safe: no React, no server imports.

/** The plain-language checks the catalog's controls fall into, in the order they are listed. */
export const CHECK_KEYS = ["keyless", "fed", "lp", "fw", "ssh"] as const;

/** One plain-language check. */
export type CheckKey = (typeof CHECK_KEYS)[number];

/**
 * The two rows the Checks window adds after an apply that are not catalog controls: the drift check
 * ("matches what was deployed") and the image scan ("no critical or high vulnerabilities").
 */
export const AFTER_APPLY_KEYS = ["matches", "vulns"] as const;

/** A row added after an apply. */
export type AfterApplyKey = (typeof AFTER_APPLY_KEYS)[number];

/** Catalog control id → its plain-language check. */
const CONTROL_CHECK: ReadonlyMap<string, CheckKey> = new Map<string, CheckKey>([
	["KEYLESS-001", "keyless"],
	["GCP-KEYLESS-001", "keyless"],
	["AZURE-KEYLESS-001", "keyless"],
	["ALI-KEYLESS-001", "keyless"],
	["OIDC-001", "fed"],
	["GCP-WIF-001", "fed"],
	["AZURE-FED-001", "fed"],
	["ALI-OIDC-001", "fed"],
	["LEASTPRIV-001", "lp"],
	["GCP-LEASTPRIV-001", "lp"],
	["AZURE-LEASTPRIV-001", "lp"],
	["ALI-LEASTPRIV-001", "lp"],
	["HCLOUD-FW-001", "fw"],
	["HCLOUD-NET-001", "ssh"],
]);

/** The plain-language check a control id belongs to, or null for an id this map does not know. */
export function checkKey(controlId: string): CheckKey | null {
	return CONTROL_CHECK.get(controlId.toUpperCase()) ?? null;
}

/** Narrows a URL value (`check=`) to a plain-language check key. */
export function isCheckKey(value: string | null | undefined): value is CheckKey {
	return CHECK_KEYS.some((k) => k === value);
}

/** The catalog control ids that belong to a check — what the export sheet and tests enumerate. */
export function controlsOf(key: CheckKey): string[] {
	return [...CONTROL_CHECK].filter(([, k]) => k === key).map(([id]) => id);
}

/** The clouds a check's "what to do" sentence is written for; anything else reads the generic one. */
const TODO_CLOUDS = ["aws", "gcp", "azure", "hetzner", "alibaba"] as const;

/** A cloud with its own "what to do" sentence. */
export type TodoCloud = (typeof TODO_CLOUDS)[number];

/** Narrows a provider to a cloud with its own "what to do" sentence. */
export function todoCloud(provider: string | null): TodoCloud | "other" {
	return TODO_CLOUDS.find((c) => c === provider) ?? "other";
}
