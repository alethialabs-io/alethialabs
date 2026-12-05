// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `access` MCP tools for the enforced SSO policy (#8657): the enforcement switch and its status.
//
// `lib/ai/mcp/surface.ts` spreads SSO_POLICY_TOOLS into the declared surface and
// `lib/ai/mcp/identity/index.ts` dispatches createSsoPolicyHandlers below. Every tool follows the
// scope rule in ./contract.ts:
//
//   - the read, `get_sso_policy`, is declared with `kind: "read"`, `scope: ACCESS_READ_SCOPE`,
//     `annotations: ACCESS_READ`, and served with `served` over the same server-side read the console's
//     `sso-enforcement` settings use (lib/rpc/procedures/sso-enforcement.ts), run as the token's actor,
//     so it asks the PDP what the page asks (`member:view`);
//   - the write, `request_sso_policy_change`, is a change request: served with `servedAccessChange`, it
//     records the switch for a person to approve and calls nothing that changes the setting. Its
//     `change` is recorded in exactly the input the access-change family
//     (lib/approvals/access-change/families/sso-policy.ts) runs through the console's own write when
//     the person approves — and only an owner's approval can pass that write;
//   - no field of either is named for a secret, and every output names its fields.
//
// The read's output is the CLI's wire shape (lib/validations/cli-sso-policy.ts), so an agent and the
// CLI read the same thing — with one narrowing. `would_lock_out` (#8835) carries the count and each
// member's display name and reason, but NOT their email or user id: no MCP tool hands an agent a
// member's email address, and the count plus names is enough for it to warn its person before it asks
// for the switch. The person sees the emails in the console or the CLI. Import nothing from surface.ts
// except types: it imports this module.

import { z } from "zod";
import type { ExternalToolContract } from "@/lib/ai/mcp/surface";
import { type HandledTool, served } from "@/lib/ai/mcp/served";
import { runWithActor } from "@/lib/authz/actor-context";
import { ssoLockoutByReasonWire, ssoPolicyWire, ssoPolicyWireOf } from "@/lib/validations/cli-sso-policy";
import { type SsoEnforcementInput, ssoLockoutReason } from "@/lib/validations/sso-enforcement";
import {
	ACCESS_CHANGE_REQUEST,
	ACCESS_CHANGE_SCOPE,
	ACCESS_GROUP,
	ACCESS_READ,
	ACCESS_READ_SCOPE,
	accessChangeInput,
	accessChangeRequestOutput,
} from "./contract";
import { type AccessHandlerDeps, type DescribedChange, servedAccessChange } from "./served";

/** The change `request_sso_policy_change` can ask for: the switch, on or off. */
const ssoPolicyChangeInput = z
	.object({
		enforced: z
			.boolean()
			.describe(
				"true to require every member to sign in through one of the organization's verified identity providers; false to let members enter however they signed in.",
			),
	})
	.describe("The enforced single sign-on switch. Owners always keep their email-code entry; that cannot be changed.");

/** Who switching it on would lock out, as an agent reads it: names and reasons, no emails. */
const mcpLockout = z
	.object({
		count: z.number().int().nonnegative(),
		by_reason: ssoLockoutByReasonWire,
		members: z.array(z.object({ name: z.string().nullable(), reason: ssoLockoutReason })),
	})
	.nullable();

/** `get_sso_policy`'s output: the CLI's wire shape, with the lock-out list's emails and ids left out. */
const ssoPolicyMcpOutput = ssoPolicyWire.extend({ would_lock_out: mcpLockout });

/** The console's read as `get_sso_policy` answers it. */
function ssoPolicyMcpOf(
	state: Parameters<typeof ssoPolicyWireOf>[0],
): z.input<typeof ssoPolicyMcpOutput> {
	const wire = ssoPolicyWireOf(state);
	const lockout = wire.would_lock_out;
	return {
		...wire,
		would_lock_out: lockout
			? {
					count: lockout.count,
					by_reason: lockout.by_reason,
					members: lockout.members.map((m) => ({ name: m.name, reason: m.reason })),
				}
			: null,
	};
}

/** The declared tools of this feature, in listing order. */
export const SSO_POLICY_TOOLS = {
	get_sso_policy: {
		title: "Get the enforced SSO policy",
		description:
			"Read whether the organization requires members to sign in through its identity provider (enforced), whether its plan includes enforced SSO (read_only without it), whether the caller may change it (an owner, on an entitled organization), and the providers and domains that are verified. Owners always keep their email-code entry. To a caller who may manage members, would_lock_out counts the members turning it on would lock out (active, not owners: outside the verified domains, or never signed in through a provider) and names the first 50; it is null for anyone else.",
		kind: "read",
		scope: ACCESS_READ_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_READ,
		inputSchema: z.object({}),
		outputSchema: ssoPolicyMcpOutput,
		replaces: [],
	},
	request_sso_policy_change: {
		title: "Request an enforced SSO change",
		description:
			"Ask a person to approve turning enforced single sign-on on or off. Nothing changes until an owner approves it in the console; give them approve_url. Turning it on needs a provider with a verified domain (get_sso_policy shows verified_providers, and would_lock_out the members it would lock out), and from then on members who did not sign in through the identity provider are stepped up at their next request and their CLI logins are refused until they sign in through it.",
		kind: "write",
		scope: ACCESS_CHANGE_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_CHANGE_REQUEST,
		inputSchema: accessChangeInput({ change: ssoPolicyChangeInput }),
		outputSchema: accessChangeRequestOutput,
		replaces: [],
	},
} satisfies Record<string, ExternalToolContract>;

/** The name of one of this feature's tools. */
export type SsoPolicyToolName = keyof typeof SSO_POLICY_TOOLS;

/** The read behind the tool, loaded when it is called so the declarations stay light. */
const reads = () => import("@/lib/rpc/procedures/sso-enforcement");

/**
 * The change a person is asked to approve, in the access-change family's input (the console's own
 * write input), and the sentence the approval page shows for it.
 */
function describeSsoPolicyChange(change: z.output<typeof ssoPolicyChangeInput>): DescribedChange {
	return {
		summary: change.enforced
			? "Turn enforced single sign-on on: members must sign in through the organization's identity provider, and members who have not are locked out until they do. Owners keep their email-code entry."
			: "Turn enforced single sign-on off: members can again enter the organization however they signed in.",
		change: { enforced: change.enforced, ownerEmailCodeBypass: true } satisfies SsoEnforcementInput,
	};
}

/** The handler of each of this feature's tools, over `deps`. */
export function createSsoPolicyHandlers(deps: AccessHandlerDeps): Record<SsoPolicyToolName, HandledTool> {
	const tools = SSO_POLICY_TOOLS;
	return {
		get_sso_policy: served(tools.get_sso_policy, async (_input, ctx) =>
			ssoPolicyMcpOf(await runWithActor(ctx.actor, async () => (await reads()).readSsoEnforcement())),
		),
		request_sso_policy_change: servedAccessChange(
			"sso_policy",
			"request_sso_policy_change",
			tools.request_sso_policy_change,
			deps,
			(input) => describeSsoPolicyChange(input.change),
		),
	};
}
