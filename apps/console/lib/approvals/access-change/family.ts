// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// AN ACCESS-CHANGE FAMILY (EDN-P1, #8737): what the approval engine needs to know about one identity
// setting — the schema its console write takes, and that write itself. Each parity unit declares its
// family in its own file under ./families/ and edits nothing else here (see ./families/index.ts).
//
// The write is the console's OWN server-side path for the setting — the `…As(actor, input)` function
// its server action is built on — so approving a change runs exactly what the approving person's own
// click would run: their permission check, their entitlement, the setting's own refusals. Nothing in
// the engine can make a change that path would not.

import { z } from "zod";
import type { AccessFeature } from "@/lib/ai/mcp/identity/contract";
import type { Actor } from "@/lib/authz/types";
import type { AccessChangeJson } from "@/lib/db/schema/access-change";
import { AccessChangeError } from "./refusal";

/** A family as its parity unit declares it: typed over its own input schema. */
export interface AccessChangeFamilyDefinition<S extends z.ZodType> {
	feature: AccessFeature;
	/** The input the console write takes. A recorded change is validated by it, and again before the write. */
	input: S;
	/**
	 * The console's write path for the setting, run as `actor` — the approving person. It must make
	 * every check the console makes (permission, entitlement, the setting's own rules) and throw a
	 * refusal when one fails; the engine records the outcome either way.
	 */
	apply(actor: Actor, input: z.output<S>): Promise<unknown>;
}

/** What validating a change answered: the change as stored, or why it is not one. */
export type ParsedChange = { ok: true; value: AccessChangeJson } | { ok: false; message: string };

/** A declared family as the engine holds it: its input type erased behind `parse` and `apply`. */
export interface AccessChangeFamily {
	feature: AccessFeature;
	/** Validates `change` with the family's schema and answers it as JSON, or why it is invalid. */
	parse(change: unknown): ParsedChange;
	/** Validates `change` again and runs the family's write as `actor`. */
	apply(actor: Actor, change: unknown): Promise<void>;
}

/** The engine's lookup: the registered family of a feature, or null when none is registered. */
export type AccessChangeFamilies = (feature: AccessFeature) => AccessChangeFamily | null;

/** The JSON a change is stored as. A family's parsed input that is not JSON (a Date, a Map) is refused. */
const storedJson = z.json();

/** The first issue of a failed parse, as a sentence. */
function firstIssue(error: z.ZodError): string {
	const issue = error.issues[0];
	if (!issue) return "The change is not valid.";
	const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
	return `${path}${issue.message}`;
}

/**
 * Declares a family. A parity unit writes, in its own file under ./families/:
 *
 *     export const SSO_POLICY_FAMILY = defineAccessChangeFamily({
 *       feature: "sso_policy",
 *       input: ssoEnforcementSchema,
 *       apply: (actor, input) => setSsoEnforcementAs(actor, input),
 *     });
 */
export function defineAccessChangeFamily<S extends z.ZodType>(
	definition: AccessChangeFamilyDefinition<S>,
): AccessChangeFamily {
	const parse = (change: unknown): ParsedChange => {
		const parsed = definition.input.safeParse(change);
		if (!parsed.success) return { ok: false, message: firstIssue(parsed.error) };
		const json = storedJson.safeParse(parsed.data);
		if (!json.success) return { ok: false, message: "The change must be plain JSON." };
		return { ok: true, value: json.data };
	};
	return {
		feature: definition.feature,
		parse,
		apply: async (actor, change) => {
			const parsed = definition.input.safeParse(change);
			if (!parsed.success) {
				throw new AccessChangeError("invalid_change", `The recorded change is no longer valid: ${firstIssue(parsed.error)}`);
			}
			await definition.apply(actor, parsed.data);
		},
	};
}
