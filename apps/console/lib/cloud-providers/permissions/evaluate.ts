// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Connector permission preflight — the pure half. A connected cloud role carries the version of the
// permission set it was created from (a tag stamped by the setup script, the OpenTofu module and the
// CloudFormation template, all generated from infra/connector/<cloud>/permissions.json). Before a plan
// or a deploy the console asks whether that role is CURRENT and refuses a stale one with the actions
// it lacks — instead of letting the apply fail halfway through, as it did on 2026-12-21 (a role made
// by an older script lacked iam:TagPolicy; the deploy hung 40 minutes and left a broken cluster).
//
// The evidence comes in three strengths, tried in this order (lib/cloud-providers/permissions/aws.ts):
//   1. the version tag — current when it is at least the required version (one cheap read);
//   2. the cloud's own policy simulation for every required action — authoritative;
//   3. the role's policy documents read back and evaluated here — for a role too old to be allowed
//      to simulate (the very roles this exists to catch can still read their own policies).
// Nothing determinate → "unknown", which never refuses: a hand-made role we cannot inspect is the
// customer's business, and the apply will say what it lacks.

import { z } from "zod";

/** How the verdict was reached, strongest first. */
export type PermissionEvidence = "tag" | "simulate" | "policies" | "none";

/** The preflight's verdict on one connected role. */
export interface ConnectorPermissionCheck {
	/** current: nothing missing · stale: refuse · unknown: could not tell, so do not refuse. */
	status: "current" | "stale" | "unknown";
	/** The version tag on the role, or null when it has none (made before versioning, or by hand). */
	roleVersion: number | null;
	/** The permission set version this console requires. */
	requiredVersion: number;
	/** Required actions the role was shown NOT to have (empty when unknown or only the tag is old). */
	missing: string[];
	evidence: PermissionEvidence;
}

/** Reads a version tag value; anything but a positive integer reads as "no version". */
export function parseVersionTag(value: string | undefined | null): number | null {
	if (!value || !/^\d+$/.test(value.trim())) return null;
	const n = Number.parseInt(value.trim(), 10);
	return n > 0 ? n : null;
}

/** One IAM policy statement, as much of it as the local evaluation reads. */
const statementSchema = z.object({
	Effect: z.enum(["Allow", "Deny"]),
	Action: z.union([z.string(), z.array(z.string())]).optional(),
	NotAction: z.union([z.string(), z.array(z.string())]).optional(),
	Condition: z.record(z.string(), z.unknown()).optional(),
});

/** An IAM policy document; a single statement may be written as an object rather than an array. */
const policyDocumentSchema = z.object({
	Statement: z.union([statementSchema, z.array(statementSchema)]),
});

type Statement = z.infer<typeof statementSchema>;

/** Normalises a string-or-list IAM field to a list. */
function list(v: string | string[] | undefined): string[] {
	if (v === undefined) return [];
	return Array.isArray(v) ? v : [v];
}

/** Whether an IAM action pattern (`*` and `?` wildcards, case-insensitive) matches an action. */
export function actionMatches(pattern: string, action: string): boolean {
	const body = pattern
		.split("")
		.map((c) => {
			if (c === "*") return ".*";
			if (c === "?") return ".";
			return /[A-Za-z0-9:_-]/.test(c) ? c : `\\${c}`;
		})
		.join("");
	return new RegExp(`^${body}$`, "i").test(action);
}

/** Whether a statement names an action, through `Action` or (inverted) `NotAction`. */
function statementCovers(s: Statement, action: string): boolean {
	if (s.Action !== undefined) return list(s.Action).some((p) => actionMatches(p, action));
	if (s.NotAction !== undefined) return !list(s.NotAction).some((p) => actionMatches(p, action));
	return false;
}

/**
 * The required actions a set of policy documents does NOT grant, evaluated locally. Deliberately
 * optimistic, because a false "missing" refuses a working role: an Allow with a condition or a narrower
 * resource still counts as granting (a region lock is a customer's right), and only an UNCONDITIONAL
 * Deny takes an action away. Documents that do not parse are skipped. Returns null when no document
 * parsed at all — that is "could not tell", not "nothing granted".
 */
export function actionsNotGranted(
	required: readonly string[],
	documents: readonly unknown[],
): string[] | null {
	const statements: Statement[] = [];
	let parsed = 0;
	for (const doc of documents) {
		const r = policyDocumentSchema.safeParse(doc);
		if (!r.success) continue;
		parsed += 1;
		statements.push(...(Array.isArray(r.data.Statement) ? r.data.Statement : [r.data.Statement]));
	}
	if (parsed === 0) return null;
	const allows = statements.filter((s) => s.Effect === "Allow");
	const denies = statements.filter((s) => s.Effect === "Deny" && s.Condition === undefined);
	return required.filter(
		(a) => !allows.some((s) => statementCovers(s, a)) || denies.some((s) => statementCovers(s, a)),
	);
}

/** What the preflight managed to learn about a role, before a verdict. */
export interface PermissionEvidenceInput {
	requiredVersion: number;
	roleVersion: number | null;
	/** Missing actions from the cloud's simulation, or null when it could not run. */
	simulatedMissing: string[] | null;
	/** Missing actions from reading the role's policies, or null when they could not be read. */
	policyMissing: string[] | null;
}

/** Turns the evidence into a verdict. The strongest evidence available wins. */
export function decideConnectorPermissions(input: PermissionEvidenceInput): ConnectorPermissionCheck {
	const base = { roleVersion: input.roleVersion, requiredVersion: input.requiredVersion };
	if (input.roleVersion !== null && input.roleVersion >= input.requiredVersion) {
		return { ...base, status: "current", missing: [], evidence: "tag" };
	}
	const [missing, evidence]: [string[] | null, PermissionEvidence] =
		input.simulatedMissing !== null
			? [input.simulatedMissing, "simulate"]
			: input.policyMissing !== null
				? [input.policyMissing, "policies"]
				: [null, "none"];
	if (missing !== null) {
		const sorted = [...new Set(missing)].sort();
		return { ...base, status: sorted.length > 0 ? "stale" : "current", missing: sorted, evidence };
	}
	// Nothing could be inspected. A role TAGGED with an older version is still known to be stale: the
	// tag is ours, so the set it names is known to lack what was added since.
	if (input.roleVersion !== null) {
		return { ...base, status: "stale", missing: [], evidence: "tag" };
	}
	return { ...base, status: "unknown", missing: [], evidence: "none" };
}

/** How many missing actions a message names before it summarises the rest. */
const NAMED_ACTIONS = 12;

/** Names the missing actions, or a count past {@link NAMED_ACTIONS}. */
function nameActions(missing: readonly string[]): string {
	if (missing.length <= NAMED_ACTIONS) return missing.join(", ");
	return `${missing.slice(0, NAMED_ACTIONS).join(", ")} and ${missing.length - NAMED_ACTIONS} more`;
}

/** What the refusal is about: the cloud's display name and the role or principal it checked. */
export interface RefusalSubject {
	cloud: string;
	principal: string;
	/** What the principal is called on that cloud: "role" (the default), "service account", … */
	noun?: string;
}

/**
 * The sentence a stale connection is refused with — the same one on the connect panel, before a plan
 * and before a deploy — or null when the check does not refuse. Says which actions are missing, which
 * version the role is on, and the one thing that fixes it.
 */
export function connectorPermissionRefusal(
	check: ConnectorPermissionCheck,
	subject: RefusalSubject,
): string | null {
	if (check.status !== "stale") return null;
	const noun = subject.noun ?? "role";
	const version =
		check.roleVersion === null
			? `It was set up before the connector's permissions were versioned (the current set is v${check.requiredVersion}).`
			: `It was set up with permission set v${check.roleVersion}; the current set is v${check.requiredVersion}.`;
	const what =
		check.missing.length > 0
			? `The ${subject.cloud} connection's ${noun} (${subject.principal}) is missing ${check.missing.length} permission${check.missing.length === 1 ? "" : "s"} Alethia's templates need: ${nameActions(check.missing)}.`
			: `The ${subject.cloud} connection's ${noun} (${subject.principal}) was set up from an older permission set and may lack permissions Alethia's templates need.`;
	return `${what} ${version} Re-run the setup command shown under Connectors → ${subject.cloud} to upgrade the connection, then try again. Nothing was planned or created.`;
}
