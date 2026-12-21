// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A failed or cancelled apply's errors, read once and said once (beta run 2026-12-21).
//
// An OpenTofu apply that fails on many resources prints one `Error:` block per resource, and the job
// page showed them as they came: one wall of text with forty "creating IAM Policy … AccessDenied …
// iam:TagPolicy" blocks run together, the only actionable fact in it repeated forty times. This reads
// that text and returns the same facts grouped by CAUSE — one line per (error code, missing action),
// with how many resources it hit and which — and names the first cause a person can act on.
//
// It keys on the provider's error CODES and on the action a permission error names, never on the
// prose around them: the codes are API contract, the messages are not. The runner classifies the same
// failure in Go (packages/core/provisioner/permission.go) and records `failure_class`/`failure_hint`
// on the job; this is what lets the page say something useful for a job a runner from before that
// classifier failed, and what groups the rest. PURE: text in, summary out.
//
// Boundary, stated so it is not widened by accident: only `Error:` blocks are read. A failure that
// prints no `Error:` (a runner crash, a refused claim) produces no groups, and the page keeps showing
// the raw message, which is the right answer for text this cannot read.

import type { CloudProviderSlug } from "@/lib/cloud-providers";

/** What a group of errors is about, which decides what the person is told to do. */
export type FailureCause = "permission" | "capacity" | "other";

/**
 * The cloud a permission or capacity error came from, read from the shape of what it names; null when
 * the error does not say. Only the clouds whose error shapes this reads ever appear.
 */
export type FailureCloud = CloudProviderSlug | null;

/** One cause, and every resource it hit. */
export interface FailureGroup {
	cause: FailureCause;
	cloud: FailureCloud;
	/** The provider's error code (`AccessDenied`, `RegionalAllocationFailed`, `403`); null when none was printed. */
	code: string | null;
	/** The permission the error says is missing (`iam:TagPolicy`); null for any other cause. */
	action: string | null;
	/** What the provider was doing, with resource names taken out: "creating IAM Policy". */
	operation: string;
	/** How many `Error:` blocks this cause accounts for. */
	count: number;
	/** The resource addresses tofu named under those blocks, each once, in the order they appeared. */
	addresses: string[];
}

/** A failure's errors, grouped. */
export interface FailureSummary {
	/** One per cause, in the order each cause first appeared. */
	groups: FailureGroup[];
	/** The first cause a person can act on: a missing permission, else no capacity, else the first. Null with no groups. */
	primary: FailureGroup | null;
	/** How many errors were read, one resource's error printed twice counted once. */
	errors: number;
}

/** Provider codes that mean "the identity may not do this". */
const PERMISSION_CODES = new Set([
	"AccessDenied",
	"AccessDeniedException",
	"UnauthorizedOperation",
	"UnauthorizedAccess",
	"AuthorizationFailed",
	"AuthorizationError",
	"LinkedAuthorizationFailed",
	"PERMISSION_DENIED",
	"Forbidden",
	"403",
]);

/**
 * Provider codes that mean "no capacity for this size here". The same list the runner retries on
 * (packages/core/provisioner/capacity.go `capacityMarkers`), so the page and the runner agree.
 */
const CAPACITY_CODES = new Set([
	"AKSCapacityHeavyUsage",
	"RegionalAllocationFailed",
	"ZonalAllocationFailed",
	"CapacityNotAvailable",
	"OverconstrainedZonalAllocationRequest",
	"OverconstrainedAllocationRequest",
	"AllocationFailed",
	"InsufficientCapacity",
	"InsufficientInstanceCapacity",
	"InsufficientDBInstanceCapacity",
	"InsufficientCacheClusterCapacity",
	"ZONE_RESOURCE_POOL_EXHAUSTED",
	"GCE_STOCKOUT",
]);

/** The longest stretch of one block that is read: a block is a paragraph, not a log. */
const BLOCK_LIMIT = 4000;

// ANSI colour codes and tofu's box-drawing gutter ("│ ", "╷", "╵"), which wrap every diagnostic.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const GUTTER = /^[ \t]*[│╷╵][ \t]?/gm;

// Where each error starts. Capital `Error:` is tofu's diagnostic; the provider's own lowercase
// "api error AccessDenied:" sits inside one and must not start another.
const ERROR_START = /(?<![A-Za-z])Error: /g;

/** The code inside one block, in order of how specific the form is. */
const CODE_PATTERNS: readonly RegExp[] = [
	// aws-sdk-go-v2: "api error AccessDenied: User: … is not authorized to perform: …"
	/api error ([A-Za-z][A-Za-z0-9_.]*):/,
	// azure: `Status: "RegionalAllocationFailed"` / `Code="AuthorizationFailed"` / `"code": "X"`
	/Status: "([A-Za-z][A-Za-z0-9_]*)"/,
	/Code="([A-Za-z][A-Za-z0-9_]*)"/,
	/"code":\s*"([A-Za-z][A-Za-z0-9_]*)"/,
	// gcp: "googleapi: Error 403: Permission 'x' denied …, forbidden"
	/googleapi: Error (\d{3})/,
	// aws-sdk-go v1 style: "AccessDenied: User: …"
	/\b((?:AccessDenied|UnauthorizedOperation|InsufficientInstanceCapacity)[A-Za-z]*):/,
	/StatusCode: (\d{3})/,
];

/** The missing action a permission error names, per cloud. */
const ACTION_PATTERNS: ReadonlyArray<{ re: RegExp; cloud: FailureCloud }> = [
	{ re: /not authorized to perform:? ([A-Za-z0-9-]+:[A-Za-z0-9*]+)/, cloud: "aws" },
	{ re: /does not have authorization to perform action '([^']+)'/, cloud: "azure" },
	{ re: /Permission '([^']+)' denied/, cloud: "gcp" },
	{ re: /permission ['"]?([a-z][a-zA-Z]*(?:\.[a-zA-Z]+){2,})['"]? (?:is )?denied/i, cloud: "gcp" },
];

const WITH_ADDRESS = /(?:^|\s)with ([^\s,]+),/;

/** The cloud a capacity code belongs to. */
function capacityCloud(code: string): FailureCloud {
	if (code.startsWith("Insufficient") && code !== "InsufficientCapacity") return "aws";
	if (code === "ZONE_RESOURCE_POOL_EXHAUSTED" || code === "GCE_STOCKOUT") return "gcp";
	return "azure";
}

/** The first capture of the first pattern that matches, or null. */
function firstMatch(text: string, patterns: readonly RegExp[]): string | null {
	for (const re of patterns) {
		const m = re.exec(text);
		if (m?.[1]) return m[1];
	}
	return null;
}

/**
 * What the provider was doing, from the block's first clause: "creating IAM Policy
 * (alethia-eks-x): operation error IAM: CreatePolicy, …" reads "creating IAM Policy". Names in
 * parentheses or quotes are taken out, so forty policies group as one operation.
 */
function operationOf(block: string): string {
	const firstLine = block.split("\n", 1)[0] ?? "";
	// Names out first, so a colon inside one ("(orphan risk: …)") does not end the clause early.
	const unnamed = firstLine.replace(/\([^)]*\)/g, "").replace(/"[^"]*"/g, "");
	const clause = unnamed.split(/: /, 1)[0] ?? unnamed;
	const cleaned = clause.replace(/\s+/g, " ").trim();
	return cleaned.length > 0 ? cleaned.slice(0, 120) : "Error";
}

/** One `Error:` block, read. */
interface ReadError {
	cause: FailureCause;
	cloud: FailureCloud;
	code: string | null;
	action: string | null;
	operation: string;
	address: string | null;
}

/** Reads one block (the text after `Error: `, up to the next one). */
function readBlock(raw: string): ReadError {
	const block = raw.slice(0, BLOCK_LIMIT);
	const code = firstMatch(block, CODE_PATTERNS);
	let action: string | null = null;
	let cloud: FailureCloud = null;
	for (const { re, cloud: c } of ACTION_PATTERNS) {
		const m = re.exec(block);
		if (m?.[1]) {
			action = m[1];
			cloud = c;
			break;
		}
	}
	const address = WITH_ADDRESS.exec(block)?.[1] ?? null;
	const operation = operationOf(block);
	if (action !== null || (code !== null && PERMISSION_CODES.has(code))) {
		return { cause: "permission", cloud, code, action, operation, address };
	}
	if (code !== null && CAPACITY_CODES.has(code)) {
		return { cause: "capacity", cloud: capacityCloud(code), code, action: null, operation, address };
	}
	return { cause: "other", cloud: null, code, action: null, operation, address };
}

/** Splits `text` into the bodies of its `Error:` blocks, gutter and colour removed. */
function errorBlocks(text: string): string[] {
	const clean = text.replace(ANSI, "").replace(GUTTER, "");
	const starts: number[] = [];
	for (const m of clean.matchAll(ERROR_START)) starts.push((m.index ?? 0) + m[0].length);
	return starts.map((start, i) => {
		const next = starts[i + 1];
		// The next block's body starts after its own "Error: "; cut before that marker.
		const end = next === undefined ? clean.length : next - "Error: ".length;
		return clean.slice(start, end).trim();
	});
}

// The runner's own wrapper around the errors it is about to repeat: it logs `Error: <execErr>`, and
// a deploy's execErr opens "tofu apply failed: exit status 1" (packages/core/provisioner/deploy.go)
// or "tofu apply failed (orphan risk: …)". That line names no cause of its own.
const WRAPPER = /^(?:tofu|terraform) (?:apply|plan|init|destroy) failed$/;

/** True for the runner's wrapper line, which carries no code and names no resource. */
function isWrapper(e: ReadError): boolean {
	return e.code === null && e.address === null && WRAPPER.test(e.operation);
}

/** The key two errors share when they have the same cause. */
function groupKey(e: ReadError): string {
	if (e.cause === "permission") return `permission|${e.code ?? ""}|${e.action ?? e.operation}`;
	return `${e.cause}|${e.code ?? ""}|${e.operation}`;
}

/**
 * Groups the `Error:` blocks of `text` by cause. Two blocks with the same code and the same missing
 * action (or, for any other error, the same code and operation) are one group, however many resources
 * they name.
 */
export function summarizeFailure(text: string): FailureSummary {
	const groups = new Map<string, FailureGroup>();
	// The same error is often printed twice — tofu's diagnostic, then the runner's "tofu apply
	// failed: …" repeating it — so one resource's error is counted once. Two resources' errors never
	// share an address; an error that names none is keyed by its whole text, spacing aside.
	const seen = new Set<string>();
	let errors = 0;
	for (const block of errorBlocks(text)) {
		const e = readBlock(block);
		if (isWrapper(e)) continue;
		const key = groupKey(e);
		const fingerprint = `${key}|${e.address ?? block.replace(/\s+/g, " ")}`;
		if (seen.has(fingerprint)) continue;
		seen.add(fingerprint);
		errors += 1;
		const group = groups.get(key);
		if (group) {
			group.count += 1;
			if (e.address && !group.addresses.includes(e.address)) group.addresses.push(e.address);
			continue;
		}
		groups.set(key, {
			cause: e.cause,
			cloud: e.cloud,
			code: e.code,
			action: e.action,
			operation: e.operation,
			count: 1,
			addresses: e.address ? [e.address] : [],
		});
	}
	const list = [...groups.values()];
	const primary =
		list.find((g) => g.cause === "permission") ??
		list.find((g) => g.cause === "capacity") ??
		list[0] ??
		null;
	return { groups: list, primary, errors };
}

/** Who holds the cloud permissions for a connection, per cloud. */
const IDENTITY: Partial<Record<CloudProviderSlug, string>> = {
	aws: "role",
	azure: "service principal",
	gcp: "service account",
};

/** One group as a line: what went wrong, without the advice. */
export function groupTitle(group: FailureGroup): string {
	if (group.cause === "permission") {
		return group.action ? `Missing permission ${group.action}` : `Permission denied${group.code ? ` (${group.code})` : ""}`;
	}
	if (group.cause === "capacity") return `No cloud capacity${group.code ? ` (${group.code})` : ""}`;
	return group.code ? `${group.operation}: ${group.code}` : group.operation;
}

/** What to do about a group, in a sentence; null when the error itself is all there is to say. */
export function groupAdvice(group: FailureGroup): string | null {
	if (group.cause === "permission") {
		const noun = group.cloud ? IDENTITY[group.cloud] : undefined;
		const holder = noun ? `The connected ${noun}` : "The connected cloud identity";
		const missing = group.action ? `is missing ${group.action}` : "was refused";
		return `${holder} ${missing}. Re-run the connection setup so it has the permission, then deploy again.`;
	}
	if (group.cause === "capacity") {
		return "The cloud region is out of capacity for this size. Try another size, zone or region.";
	}
	return null;
}
