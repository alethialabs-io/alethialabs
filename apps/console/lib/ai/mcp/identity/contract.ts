// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE ACCESS TOOL GROUP'S CONTRACT (EDN-P0, #8649): the pieces every identity-governance tool is
// declared from, and the rule each one is checked against.
//
// The `access` group holds the MCP tools of five settings that decide who can enter an organization:
// the enforced SSO policy, IdP group mappings, SCIM provisioning, audit-log streaming and the sign-in
// policy. Each feature declares its tools in its own module beside this one (sso-policy.ts,
// group-mapping.ts, scim.ts, audit-stream.ts, sign-in-policy.ts), and `lib/ai/mcp/surface.ts` spreads
// them into `EXTERNAL_TOOLS`.
//
// THE SCOPE RULE, decided here:
//
//   1. A read needs the `read` scope, as every other read does.
//   2. A write never changes anything. It records a change request that a person approves in the
//      console, as `request_apply` does for a plan. The tool needs the `apply` scope, which unlocks
//      only the request for an approval, never the change. Its output is exactly
//      {@link accessChangeRequestOutput}, and its input carries a reason and an idempotency key
//      ({@link accessChangeInput}).
//   3. No secret crosses the agent boundary, either way. No input or output field may be named for
//      a secret (a SCIM bearer token, an audit-stream signing secret, an OIDC client secret), and an
//      output names every field it can carry, so no open record can smuggle one. A person creates or
//      rotates a secret in the console or the CLI, which shows it once.
//   4. Personal second-factor enrolment (TOTP, passkeys) is console-only. Those names are on the AI
//      tool denylist (`lib/ai/tools/registry.ts`), so no tool, in-app or external, can be one.
//
// This module is import-free at runtime apart from zod, because `surface.ts` imports the feature
// modules that import it. Nothing here may import `surface.ts` other than as a type.

import { z } from "zod";
import type { AgentScope, ExternalToolAnnotations, ExternalToolContract } from "@/lib/ai/mcp/surface";

/** The `?features=` group every identity-governance tool belongs to. */
export const ACCESS_GROUP = "access";

/** The five features of the group, one module and one parity unit each. */
export const ACCESS_FEATURES = ["sso_policy", "group_mapping", "scim", "audit_stream", "sign_in_policy"] as const;

/** One of {@link ACCESS_FEATURES}. */
export type AccessFeature = (typeof ACCESS_FEATURES)[number];

/** The scope an access read needs. */
export const ACCESS_READ_SCOPE = "read" satisfies AgentScope;

/** The scope an access change request needs: the one that unlocks only an approval request. */
export const ACCESS_CHANGE_SCOPE = "apply" satisfies AgentScope;

/** An access read: changes nothing, safe to repeat, reaches nothing outside Alethia. */
export const ACCESS_READ: ExternalToolAnnotations = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
};

/**
 * An access change request. It records a request and changes nothing itself, but what a person
 * approves can lock members out of the organization, so a client is told to treat it as destructive.
 * The same idempotency key answers with the same request.
 */
export const ACCESS_CHANGE_REQUEST: ExternalToolAnnotations = {
	readOnlyHint: false,
	destructiveHint: true,
	idempotentHint: true,
	openWorldHint: false,
};

/** The requester's note on a change request, shown to the approver as untrusted text. */
export const accessChangeReason = z
	.string()
	.max(500)
	.optional()
	.describe("A short note for the approver. It is shown to them as untrusted text.");

/** The key that makes a change request safe to repeat. */
export const accessChangeKey = z
	.string()
	.min(8)
	.max(128)
	.describe(
		"A key you choose for this request. Repeating the call with the same key returns the first request instead of making another.",
	);

/**
 * The input of an access change request: the feature's own fields, then the note and the key every
 * change request takes. Declare a write's `inputSchema` with this so the rule below finds both.
 */
export function accessChangeInput<S extends z.ZodRawShape>(shape: S) {
	return z.object({ ...shape, reason: accessChangeReason, idempotency_key: accessChangeKey });
}

/** The lifecycle of a change request. `consumed` means the approved change has been made. */
export const ACCESS_CHANGE_STATUSES = [
	"pending",
	"approved",
	"rejected",
	"expired",
	"superseded",
	"consumed",
] as const;

/** What every access change request returns, and the only thing it returns. */
export const accessChangeRequestOutput = z.object({
	approval_id: z.string(),
	status: z.enum(ACCESS_CHANGE_STATUSES),
	approve_url: z.string().describe("Give this link to the user. Only a person can approve."),
	digest_prefix: z
		.string()
		.length(8)
		.describe("First 8 characters of the change's digest. The approval page shows the same value."),
	summary: z.string().describe("The change the person is asked to approve, in one sentence."),
	expires_at: z.string().describe("ISO 8601. An expired request counts as rejected."),
});

/** The output of an access change request. */
export type AccessChangeRequestResult = z.input<typeof accessChangeRequestOutput>;

/** The declarations of one feature's tools, keyed by tool name. */
export type AccessToolDeclarations = Record<string, ExternalToolContract>;

/** The words that name a secret anywhere in a field name. */
const SECRET_WORDS: ReadonlySet<string> = new Set(["secret", "password", "passphrase", "private", "bearer"]);

/** The word that names a secret when a field name ends in it (`token`, `scim_token`), but not before
 *  another word (`token_prefix`, `tokens_issued`), which name a secret's harmless metadata. */
const SECRET_LAST_WORD = "token";

/** `key` names a secret as the last word (`api_key`, `signing_key`) unless the word before it says it
 *  is not one: an idempotency key is the caller's own label, and a public key is public. */
const NON_SECRET_KEY_QUALIFIERS: ReadonlySet<string> = new Set(["idempotency", "public"]);

/** The lower-case words of a field name, split at every non-alphanumeric and at camelCase humps. */
function fieldWords(name: string): string[] {
	return name
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((word) => word.length > 0);
}

/** True when a field name reads as a secret. */
export function isSecretFieldName(name: string): boolean {
	const words = fieldWords(name);
	const last = words.at(-1);
	const beforeLast = words.at(-2);
	if (words.some((word) => SECRET_WORDS.has(word))) return true;
	if (last === SECRET_LAST_WORD) return true;
	return last === "key" && words.length > 1 && !(beforeLast !== undefined && NON_SECRET_KEY_QUALIFIERS.has(beforeLast));
}

/** Narrows a JSON Schema node to an object, so its keywords can be read. */
function isSchemaObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What a walk of one JSON Schema found: every property name, and whether any node is open. */
interface SchemaWalk {
	fields: string[];
	open: boolean;
}

/** Walks a JSON Schema node and every node under it, collecting property names and open records. */
function walkSchema(node: unknown, walk: SchemaWalk): void {
	if (Array.isArray(node)) {
		for (const item of node) walkSchema(item, walk);
		return;
	}
	if (!isSchemaObject(node)) return;
	const properties = node.properties;
	if (isSchemaObject(properties)) {
		for (const [name, child] of Object.entries(properties)) {
			walk.fields.push(name);
			walkSchema(child, walk);
		}
	}
	const additional = node.additionalProperties;
	if (additional === true || isSchemaObject(additional)) walk.open = true;
	if (node.type === "object" && properties === undefined && additional === undefined) walk.open = true;
	for (const key of ["items", "prefixItems", "anyOf", "oneOf", "allOf", "not", "$defs"] as const) {
		const child = node[key];
		if (key === "$defs" && isSchemaObject(child)) {
			for (const def of Object.values(child)) walkSchema(def, walk);
		} else {
			walkSchema(child, walk);
		}
	}
}

/** The property names of a zod object schema at every depth, and whether it admits unnamed keys. */
function schemaFields(schema: z.ZodObject, io: "input" | "output"): SchemaWalk {
	const walk: SchemaWalk = { fields: [], open: false };
	walkSchema(z.toJSONSchema(schema, { io, unrepresentable: "any" }), walk);
	return walk;
}

/**
 * Lists every access-group rule `tool` breaks; an empty list means it may be declared. The general
 * contract rules (`toolContractViolations` in surface.ts) apply as well, and are not repeated here.
 */
export function accessContractViolations(tool: ExternalToolContract): string[] {
	const violations: string[] = [];
	if (tool.group !== ACCESS_GROUP) violations.push(`an access tool must be in the ${ACCESS_GROUP} group`);
	if (tool.kind === "meta") violations.push("an access tool must be a read or a change request");
	if (tool.kind === "read" && tool.scope !== ACCESS_READ_SCOPE) {
		violations.push(`an access read must require the ${ACCESS_READ_SCOPE} scope`);
	}
	if (tool.kind === "write") {
		if (tool.scope !== ACCESS_CHANGE_SCOPE) {
			violations.push(`an access change request must require the ${ACCESS_CHANGE_SCOPE} scope`);
		}
		if (tool.outputSchema !== accessChangeRequestOutput) {
			violations.push("an access write must return accessChangeRequestOutput: it requests a change, never makes one");
		}
		const shape = tool.inputSchema.shape;
		if (shape.idempotency_key !== accessChangeKey || shape.reason !== accessChangeReason) {
			violations.push("an access write must take a reason and an idempotency key (accessChangeInput)");
		}
	}
	const input = schemaFields(tool.inputSchema, "input");
	const output = schemaFields(tool.outputSchema, "output");
	const secrets = [...new Set([...input.fields, ...output.fields].filter(isSecretFieldName))];
	if (secrets.length > 0) {
		violations.push(`an access tool must not carry a secret: ${secrets.sort().join(", ")}`);
	}
	if (output.open) violations.push("an access tool's output must name every field it can carry");
	return violations;
}
