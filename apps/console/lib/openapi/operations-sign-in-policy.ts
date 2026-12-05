// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from "zod";
import {
	badRequest,
	conflict,
	forbidden,
	type OpenApiOperation,
	type OperationResponse,
	ok,
	serverError,
} from "@/lib/openapi/operation-kit";
import { cliSignInPolicyResponse, cliSignInPolicyUpdatedResponse, signInPolicyBody } from "@/lib/validations/cli-contract";

/** The 402 a change answers when the organization's plan or licence does not include the setting. */
const planRequired: OperationResponse = {
	status: 402,
	description:
		"The plan does not include the setting the change tightens: the second-factor settings need Pro or above, the session lifetimes need Enterprise. Relaxing a setting back to its default never needs a plan, so an organization whose plan lapsed keeps what it set and can still switch it off.",
};

/**
 * The `/api/cli/sign-in-policy` operations: the sign-in, second-factor and session policy (#8661).
 * The routes call the same server-side code as the console's `sign-in-policy` settings — the read
 * `readSignInPolicy` and the one write path `updateSignInPolicyAs`; there is no second
 * implementation. Spread into `OPERATIONS` by lib/openapi/operations.ts.
 */
export const SIGN_IN_POLICY_OPERATIONS: readonly OpenApiOperation[] = [
	{
		method: "get",
		path: "/api/cli/sign-in-policy",
		operationId: "getSignInPolicy",
		tag: "Access",
		summary: "Get the sign-in policy",
		description:
			"The organization's second-factor requirement (and whether only a passkey or security key counts, and whether identity-provider MFA is required), its absolute and idle session lifetimes (`null` is the instance default, and no idle timeout), whether the plan includes each group of settings, and whether the caller may change them (an active owner). To a caller who may manage members (`member:manage_members`), `would_step_up` counts the active members, owners included, that requiring a second factor would step up — `no_second_factor`, or `not_phishing_resistant` (only an authenticator app while only a passkey or security key counts) — and names the first 50 by name. Which factors count is the current policy's passkeys-only setting, or the one `proposed_phishing_resistant_only` proposes, so a client can show exactly who a change would step up before it makes it. It is computed from which factors a member holds, never their secrets or credential ids. For anyone else it is `null`.",
		permission: { action: "view", resource: "member" },
		query: [
			{
				name: "proposed_phishing_resistant_only",
				description:
					"`true` or `false`: count `would_step_up` as if only a passkey or security key counted (or as if an authenticator app counted too), instead of under the current policy. The policy itself is answered as it stands.",
				schema: z.enum(["true", "false"]),
			},
		],
		responses: [ok(cliSignInPolicyResponse, "The policy."), badRequest, forbidden, serverError],
	},
	{
		method: "put",
		path: "/api/cli/sign-in-policy",
		operationId: "setSignInPolicy",
		tag: "Access",
		summary: "Change the sign-in policy",
		description:
			"The same write as the console's sign-in policy setting. Only the fields sent change; a lifetime sent as `null` goes back to the default. Only an active owner may change it (403 otherwise). The absolute lifetime is 60 to 43200 minutes and the idle timeout 15 to 10080 (400 otherwise). Tightening the second-factor settings needs Pro or above and the lifetimes Enterprise (402 otherwise). Requiring a second factor needs the owner to hold one (409, `owner_needs_second_factor`), and requiring a passkey needs the owner to hold a passkey or security key (409, `owner_needs_passkey`). Once tightened, a member whose session does not comply is stepped up at their next request, and a CLI login approved by such a session is refused with 403 and code `sign_in_policy`. Answers the policy as it now stands and whether this call changed it; a call that changes nothing records nothing.",
		permission: { action: "manage_members", resource: "member" },
		body: signInPolicyBody,
		responses: [
			ok(cliSignInPolicyUpdatedResponse, "The policy as it now stands."),
			badRequest,
			planRequired,
			forbidden,
			conflict,
			serverError,
		],
	},
];
