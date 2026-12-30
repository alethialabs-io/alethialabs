// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The refusals of a project create that concern the CALLER rather than the request, with the sentence
// every surface shows for each. The console shows the sentence above its Create button, MCP answers
// it as the tool's refusal, and the CLI returns it in a 403 body with the code.
//
// Three different fixes, so three codes:
//   · `forbidden` — this person may not create projects here: an owner or an admin can grant it;
//   · `read_only` — the organization's plan lapsed: renewing the plan is the fix;
//   · `scope`     — the token or agent connection is limited, whatever its person may do: a credential
//                   with the missing scope, or without a project list, is the fix.

import { type ForbiddenError } from "@/lib/authz/types";
import {
	INSUFFICIENT_SCOPE,
	PLAN_LAPSED_READ_ONLY,
	PROJECT_NOT_PERMITTED,
	requiredScopes,
} from "@/lib/authz/scope-ceiling";

/** Why a caller may not create a project. */
export type CreateRefusalCode = "forbidden" | "read_only" | "scope";

/** A caller refusal: its code and the sentence to show. */
export interface CreateRefusal {
	readonly code: CreateRefusalCode;
	readonly error: string;
}

/** The sentence for a person without the create permission in this organization. */
export const CREATE_FORBIDDEN_SENTENCE =
	"You can't create projects in this organization. Ask an owner or an admin for access.";

/** The sentence for an organization whose plan lapsed. */
export const CREATE_READ_ONLY_SENTENCE =
	"This organization is read-only because its plan lapsed. Renew the plan to create projects.";

/** The scopes a credential needs to create a project, named for the sentence (today: `design`). */
const CREATE_SCOPES = requiredScopes("create", "project").join(", ");

/** The sentence for a credential whose scopes do not include the create scope. */
export const CREATE_SCOPE_SENTENCE = `This token or agent connection can't create projects: it does not have the ${CREATE_SCOPES} scope. Use a credential that has it.`;

/** The sentence for a credential limited to a list of projects, which cannot name a new one. */
export const CREATE_PROJECT_LIST_SENTENCE =
	"This token or agent connection is limited to a list of projects, so it can't create a new one. Use a credential that is not limited to projects.";

/**
 * The refusal for a guard's {@link ForbiddenError}, or null when the error is not the create guard's:
 * only a refusal of `create` on a project is answered here. Any other ForbiddenError raised during a
 * create is a defect in the request's path, not advice for the caller, and the caller rethrows it.
 */
export function createRefusalFor(err: ForbiddenError): CreateRefusal | null {
	if (err.action !== "create" || err.resource.type !== "project") return null;
	switch (err.reason) {
		case PLAN_LAPSED_READ_ONLY:
			return { code: "read_only", error: CREATE_READ_ONLY_SENTENCE };
		case INSUFFICIENT_SCOPE:
			return { code: "scope", error: CREATE_SCOPE_SENTENCE };
		case PROJECT_NOT_PERMITTED:
			return { code: "scope", error: CREATE_PROJECT_LIST_SENTENCE };
		default:
			return { code: "forbidden", error: CREATE_FORBIDDEN_SENTENCE };
	}
}
