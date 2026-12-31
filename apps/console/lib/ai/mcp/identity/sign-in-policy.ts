// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `access` MCP tools for the sign-in policy (#8661): the second-factor requirement,
// phishing-resistant factors only, IdP MFA and the session lifetimes. Never enrolment: a person's
// own second factor is set up in the console only, and no tool here reaches it.
//
// `lib/ai/mcp/surface.ts` spreads SIGN_IN_POLICY_TOOLS into the declared surface and
// `lib/ai/mcp/identity/index.ts` dispatches createSignInPolicyHandlers below. Every tool follows the
// scope rule in ./contract.ts:
//
//   - the read, `get_sign_in_policy`, is declared with `kind: "read"`, `scope: ACCESS_READ_SCOPE`,
//     `annotations: ACCESS_READ`, and served with `served` over the same server-side read the
//     console's sign-in policy settings use (lib/rpc/procedures/sign-in-policy.ts), run as the
//     token's actor, so it asks the PDP what the page asks (`member:view`);
//   - the write, `request_sign_in_policy_change`, is a change request: served with
//     `servedAccessChange`, it records the change for a person to approve and calls nothing that
//     changes the setting. Its `change` is recorded in exactly the input the access-change family
//     (lib/approvals/access-change/families/sign-in-policy.ts) runs through the console's one write
//     path when the person approves — and only an owner's approval can pass that write. A change the
//     console's schema refuses (a lifetime out of bounds, nothing to change) is refused here, before
//     anything is recorded;
//   - no field of either is named for a secret, and every output names its fields.
//
// The read's output is the CLI's wire shape (lib/validations/cli-sign-in-policy.ts), so an agent and
// the CLI read the same thing, and it takes the same proposed passkeys-only setting the CLI's
// `?proposed_phishing_resistant_only=` does (#8656 Q11) — with one narrowing. `would_step_up` (#8848) carries the count and each
// member's display name and reason, but NOT their email or user id: no MCP tool hands an agent a
// member's email address, and the count plus names is enough for it to warn its person before it asks
// for the change (#8835 made the same choice for `get_sso_policy`). The person sees the emails in the
// console or the CLI. Import nothing from surface.ts except types: it imports this module.

import { z } from "zod";
import type { ExternalToolContract } from "@/lib/ai/mcp/surface";
import { type HandledTool, served } from "@/lib/ai/mcp/served";
import { runWithActor } from "@/lib/authz/actor-context";
import { signInPolicyUpdateOf, signInPolicyWire, signInPolicyWireOf } from "@/lib/validations/cli-sign-in-policy";
import {
	SESSION_IDLE_MINUTES,
	SESSION_MAX_AGE_MINUTES,
	type SignInPolicyUpdate,
	signInPolicyUpdateSchema,
	signInStepUpReason,
} from "@/lib/validations/sign-in-policy";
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

/** The change `request_sign_in_policy_change` can ask for: any of the settings, only those named change. */
const signInPolicyChangeInput = z
	.object({
		require_second_factor: z
			.boolean()
			.optional()
			.describe("true to require every member to prove a second factor (an authenticator app, a passkey or a security key) before they act; false to stop requiring it."),
		second_factor_phishing_resistant_only: z
			.boolean()
			.optional()
			.describe("true to count only a passkey or security key as the second factor; false to also accept an authenticator app."),
		require_idp_mfa_claim: z
			.boolean()
			.optional()
			.describe("true to require that a member who signs in through the identity provider did MFA there; false to stop requiring it."),
		session_max_age_minutes: z
			.number()
			.int()
			.nullable()
			.optional()
			.describe(
				`The absolute session lifetime in minutes, ${SESSION_MAX_AGE_MINUTES.min} to ${SESSION_MAX_AGE_MINUTES.max}; null for the instance default.`,
			),
		session_idle_minutes: z
			.number()
			.int()
			.nullable()
			.optional()
			.describe(`The idle timeout in minutes, ${SESSION_IDLE_MINUTES.min} to ${SESSION_IDLE_MINUTES.max}; null for none.`),
	})
	.describe("The settings to change. Only the settings named change; name at least one.");

/** Who requiring a second factor would step up, as an agent reads it: names and reasons, no emails. */
const mcpStepUp = z
	.object({
		count: z.number().int().nonnegative(),
		members: z.array(z.object({ name: z.string().nullable(), reason: signInStepUpReason })),
	})
	.nullable();

/** `get_sign_in_policy`'s output: the CLI's wire shape, with the step-up list's emails and ids left out. */
const signInPolicyMcpOutput = signInPolicyWire.extend({ would_step_up: mcpStepUp });

/** The console's read as `get_sign_in_policy` answers it. */
function signInPolicyMcpOf(b: Parameters<typeof signInPolicyWireOf>[0]): z.input<typeof signInPolicyMcpOutput> {
	const wire = signInPolicyWireOf(b);
	const stepUp = wire.would_step_up;
	return {
		...wire,
		would_step_up: stepUp
			? { count: stepUp.count, members: stepUp.members.map((m) => ({ name: m.name, reason: m.reason })) }
			: null,
	};
}

/** The declared tools of this feature, in listing order. */
export const SIGN_IN_POLICY_TOOLS = {
	get_sign_in_policy: {
		title: "Read the sign-in policy",
		description:
			"Read the organization's sign-in policy: whether members must prove a second factor, whether only a passkey or security key counts, whether identity-provider MFA is required, the absolute and idle session lifetimes in minutes (null is the default), whether the plan includes the second-factor settings (Pro and up) and the lifetimes (Enterprise), and whether the caller may change it (an owner). To a caller who may manage members, would_step_up counts the active members (owners included) that requiring a second factor would step up — no second factor at all, or only an authenticator app when only passkeys count — and names the first 50 with that reason; it is null for anyone else. Before asking for a change that turns passkeys-only on or off, pass that value as proposed_phishing_resistant_only so would_step_up counts who the change itself would step up.",
		kind: "read",
		scope: ACCESS_READ_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_READ,
		inputSchema: z.object({
			proposed_phishing_resistant_only: z
				.boolean()
				.optional()
				.describe(
					"Count would_step_up as if only a passkey or security key counted (true) or as if an authenticator app counted too (false), instead of under the current policy. The policy itself is answered as it stands.",
				),
		}),
		outputSchema: signInPolicyMcpOutput,
		replaces: [],
	},
	request_sign_in_policy_change: {
		title: "Request a sign-in policy change",
		description:
			"Ask a person to approve a change to the sign-in policy: the second-factor requirement, phishing-resistant factors only, identity-provider MFA, or the session lifetimes. Nothing changes until an owner approves it in the console; give them approve_url. Tightening the policy steps up every member whose session does not comply at their next request (get_sign_in_policy's would_step_up names who lacks a compliant factor), and an owner can only require a factor they hold themselves. A person's own second factor cannot be set up here: that is done in the console.",
		kind: "write",
		scope: ACCESS_CHANGE_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_CHANGE_REQUEST,
		inputSchema: accessChangeInput({ change: signInPolicyChangeInput }),
		outputSchema: accessChangeRequestOutput,
		replaces: [],
	},
} satisfies Record<string, ExternalToolContract>;

/** The name of one of this feature's tools. */
export type SignInPolicyToolName = keyof typeof SIGN_IN_POLICY_TOOLS;

/** The read behind the tool, loaded when it is called so the declarations stay light. */
const reads = () => import("@/lib/rpc/procedures/sign-in-policy");

/** A lifetime as a person reads it. */
function lifetime(minutes: number | null, none: string): string {
	return minutes === null ? none : `${minutes} minutes`;
}

/** Each setting the change names, as a phrase. */
function phrases(change: SignInPolicyUpdate): string[] {
	const out: string[] = [];
	const onOff = (on: boolean | undefined, what: string) => {
		if (on !== undefined) out.push(`${on ? "require" : "stop requiring"} ${what}`);
	};
	onOff(change.requireSecondFactor, "a second factor");
	onOff(change.secondFactorPhishingResistantOnly, "a passkey or security key as the second factor");
	onOff(change.requireIdpMfaClaim, "MFA at the identity provider");
	if (change.sessionMaxAgeMinutes !== undefined) {
		out.push(`set the session lifetime to ${lifetime(change.sessionMaxAgeMinutes, "the default")}`);
	}
	if (change.sessionIdleMinutes !== undefined) {
		out.push(`set the idle timeout to ${lifetime(change.sessionIdleMinutes, "none")}`);
	}
	return out;
}

/** Whether the change could ask more of a member's session than before. */
function tightens(change: SignInPolicyUpdate): boolean {
	return (
		change.requireSecondFactor === true ||
		change.secondFactorPhishingResistantOnly === true ||
		change.requireIdpMfaClaim === true ||
		typeof change.sessionMaxAgeMinutes === "number" ||
		typeof change.sessionIdleMinutes === "number"
	);
}

/** The change with only the settings it names, as plain JSON. */
function namedOnly(change: SignInPolicyUpdate): { [key: string]: boolean | number | null } {
	const out: { [key: string]: boolean | number | null } = {};
	for (const [key, value] of Object.entries(change)) {
		if (value !== undefined) out[key] = value;
	}
	return out;
}

/**
 * The change a person is asked to approve, in the access-change family's input (the console's own
 * write input, checked by its schema here so a refused change is never recorded), and the sentence
 * the approval page shows for it.
 */
function describeSignInPolicyChange(change: z.output<typeof signInPolicyChangeInput>): DescribedChange {
	const parsed = signInPolicyUpdateSchema.safeParse(signInPolicyUpdateOf(change));
	if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "The change is not valid.");
	const said = phrases(parsed.data).join(", ");
	const sentence = `Change the sign-in policy: ${said}.`;
	return {
		summary: tightens(parsed.data)
			? `${sentence} Members whose session does not meet it are asked to sign in again or prove a compliant second factor at their next request.`
			: sentence,
		change: namedOnly(parsed.data),
	};
}

/** The handler of each of this feature's tools, over `deps`. */
export function createSignInPolicyHandlers(deps: AccessHandlerDeps): Record<SignInPolicyToolName, HandledTool> {
	const tools = SIGN_IN_POLICY_TOOLS;
	return {
		get_sign_in_policy: served(tools.get_sign_in_policy, async (input, ctx) => {
			const proposed = input.proposed_phishing_resistant_only;
			const read = proposed === undefined ? {} : { proposedPhishingResistantOnly: proposed };
			return signInPolicyMcpOf(await runWithActor(ctx.actor, async () => (await reads()).readSignInPolicy(read)));
		}),
		request_sign_in_policy_change: servedAccessChange(
			"sign_in_policy",
			"request_sign_in_policy_change",
			tools.request_sign_in_policy_change,
			deps,
			(input) => describeSignInPolicyChange(input.change),
		),
	};
}
