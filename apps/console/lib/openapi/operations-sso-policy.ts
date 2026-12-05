// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import {
	badRequest,
	conflict,
	forbidden,
	type OpenApiOperation,
	type OperationResponse,
	ok,
	serverError,
} from "@/lib/openapi/operation-kit";
import { cliSsoPolicyResponse, cliSsoPolicyUpdatedResponse, ssoPolicyBody } from "@/lib/validations/cli-contract";

/** The 402 the switch answers when the organization's plan or licence does not include enforced SSO. */
const planRequired: OperationResponse = {
	status: 402,
	description:
		"Enforced single sign-on needs an Enterprise plan. The organization's plan or licence does not include it, so the setting is read-only; an organization that enforced it keeps enforcing it.",
};

/**
 * The `/api/cli/sso-policy` operations: the enforced SSO policy (#8657). The routes call the same
 * server-side code as the console's `sso-enforcement` read and action; there is no second
 * implementation. Spread into `OPERATIONS` by lib/openapi/operations.ts.
 */
export const SSO_POLICY_OPERATIONS: readonly OpenApiOperation[] = [
	{
		method: "get",
		path: "/api/cli/sso-policy",
		operationId: "getSsoPolicy",
		tag: "Access",
		summary: "Get the enforced SSO policy",
		description:
			"Whether members must sign in through one of the organization's verified identity providers, whether its plan includes enforced single sign-on (`read_only` without it), whether the caller may change it (an owner, on an entitled organization), and the verified providers and domains. Owners always keep their email-code entry. To a caller who may manage members (`member:manage_members`), `would_lock_out` counts the active members who are not owners and whom switching it on would lock out — outside the verified domains, or never signed in through a verified provider — splits that count by reason (`by_reason`), and names the first 50; for anyone else it is `null`.",
		permission: { action: "view", resource: "member" },
		responses: [ok(cliSsoPolicyResponse, "The policy."), forbidden, serverError],
	},
	{
		method: "put",
		path: "/api/cli/sso-policy",
		operationId: "setSsoPolicy",
		tag: "Access",
		summary: "Turn enforced SSO on or off",
		description:
			"The same write as the console's enforced single sign-on setting. Only an active owner may change it (403 otherwise), the organization needs the Enterprise entitlement (402 otherwise), and switching on needs at least one provider with a verified domain (409 otherwise). `owner_email_code_bypass` may be left out; `false` is refused with 400, because owners always keep their email-code entry. Once on, a member's next request steps up to single sign-on, and a CLI login approved by a session that did not sign in through the organization's provider is refused with 403 and code `sign_in_policy`. Answers the policy as it now stands and whether this call changed it; a call that changes nothing records nothing.",
		permission: { action: "manage_members", resource: "member" },
		body: ssoPolicyBody,
		responses: [ok(cliSsoPolicyUpdatedResponse, "The policy as it now stands."), badRequest, planRequired, forbidden, conflict, serverError],
	},
];
