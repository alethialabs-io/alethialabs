"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A person's own second factor (EDN-E9; editions identity spec §3.3, §6.2): setting up an
// authenticator app, proving a factor on the current session (the step-up the sign-in policy asks
// for), replacing the recovery codes, and removing the app. Passkeys are registered, listed and
// removed through the Better Auth passkey client (`authClient.passkey`, lib/auth/client.ts).
//
// Every action is the signed-in person's, on their own session, and is not scoped to an
// organization: a person is asked to set up or prove a factor BEFORE they may act in the
// organization that requires it, so these must not pass through that organization's sign-in policy
// themselves. They therefore resolve only the session (`getOwnerScope`), never an org actor. Each is
// performed by the enterprise session-policy module through `callSessionPolicyEndpoint`, which takes
// the person from the session cookie; no input names a user. Setting up a factor is a console
// operation only: the CLI and MCP have none.
//
// The module's rules: one authenticator app, replaced by removing it first; adding any factor while
// holding one takes a session that proved a factor; five wrong codes lock the factor for fifteen
// minutes; a code is accepted once and a recovery code is used once.

import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { getOwnerScope } from "@/lib/auth/owner";
import { getInjectedActor } from "@/lib/authz/actor-context";
import { callSessionPolicyEndpoint } from "@/lib/rpc/procedures/sign-in-policy";
import {
	type RemoveTotpInput,
	removeTotpSchema,
	type SecondFactorCodeInput,
	secondFactorCodeSchema,
} from "@/lib/validations/sign-in-policy";
import { sentence } from "@/i18n/sentences";

/** What starting to set up an authenticator app answers: the seed, once. */
export interface TotpEnrolment {
	/** The seed as base32, for typing in by hand. */
	secret: string;
	/** The `otpauth://` URI, for a QR code. */
	otpauthUri: string;
}

/** A new set of recovery codes, shown once. */
export interface RecoveryCodes {
	recoveryCodes: string[];
}

/** A proof on the current session: which kind, and the recovery codes left after a recovery code. */
export interface SecondFactorProof {
	kind: "totp" | "recovery_code";
	recoveryCodesLeft: number | null;
}

/** A property of an unknown value, when it is an object that has it. */
function prop(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** A string property of the module's answer; anything else is a broken answer. */
function stringOf(value: unknown, key: string): string {
	const found = prop(value, key);
	if (typeof found === "string") return found;
	throw new Error(`second-factor: the module answered without "${key}"`);
}

/** The recovery codes of the module's answer. */
function codesOf(value: unknown): RecoveryCodes {
	const found = prop(value, "recoveryCodes");
	if (Array.isArray(found) && found.every((code): code is string => typeof code === "string")) {
		return { recoveryCodes: found };
	}
	throw new Error("second-factor: the module answered without recovery codes");
}

/**
 * The signed-in person, refusing a caller that is not a browser session: an agent's token acts for
 * a person but never manages that person's factors.
 */
async function requirePersonSession(): Promise<void> {
	if (getInjectedActor()) {
		throw new ActionRefusal("conflict", sentence("manageSecondFactorInConsole"), undefined, "CONSOLE_ONLY");
	}
	await getOwnerScope();
}

/** No input. */
const noInput = z.object({}).strict();

/** Starts setting up an authenticator app: a new seed, handed back once, unconfirmed until a code proves it. */
export async function startTotpEnrolment(): Promise<ActionResult<TotpEnrolment>> {
	return defineAction({
		input: noInput,
		run: async () => {
			await requirePersonSession();
			const answer = await callSessionPolicyEndpoint("/alethia/second-factor/totp/enrol", {});
			return { secret: stringOf(answer, "secret"), otpauthUri: stringOf(answer, "otpauthUri") };
		},
	})({});
}

/**
 * Confirms the authenticator app with a code from it. This session counts as having proved it, and
 * the first ten recovery codes are answered, once.
 */
export async function confirmTotpEnrolment(raw: SecondFactorCodeInput): Promise<ActionResult<RecoveryCodes>> {
	return defineAction({
		input: secondFactorCodeSchema,
		run: async ({ input }) => {
			await requirePersonSession();
			return codesOf(await callSessionPolicyEndpoint("/alethia/second-factor/totp/confirm", { code: input.code }));
		},
	})(raw);
}

/** Proves the second factor on this session with a code from the app or a recovery code. */
export async function verifySecondFactor(raw: SecondFactorCodeInput): Promise<ActionResult<SecondFactorProof>> {
	return defineAction({
		input: secondFactorCodeSchema,
		run: async ({ input }) => {
			await requirePersonSession();
			const answer = await callSessionPolicyEndpoint("/alethia/second-factor/verify", { code: input.code });
			const kind = prop(answer, "kind");
			const left = prop(answer, "recoveryCodesLeft");
			if (left !== null && typeof left !== "number") {
				throw new Error("second-factor: the module answered a proof it does not describe");
			}
			if (kind === "totp" || kind === "recovery_code") {
				const proof: SecondFactorProof = { kind, recoveryCodesLeft: left };
				return proof;
			}
			throw new Error("second-factor: the module answered a proof it does not describe");
		},
	})(raw);
}

/** Replaces every recovery code, given a current code from the app; the new set is answered once. */
export async function regenerateRecoveryCodes(raw: SecondFactorCodeInput): Promise<ActionResult<RecoveryCodes>> {
	return defineAction({
		input: secondFactorCodeSchema,
		run: async ({ input }) => {
			await requirePersonSession();
			return codesOf(await callSessionPolicyEndpoint("/alethia/second-factor/recovery-codes", { code: input.code }));
		},
	})(raw);
}

/**
 * Removes the authenticator app and its recovery codes, given a current code or a recovery code (an
 * app whose setup was never confirmed needs none). An organization that requires a second factor
 * asks for a new one at the person's next request there.
 */
export async function removeTotpFactor(raw: RemoveTotpInput): Promise<ActionResult<{ removed: true }>> {
	return defineAction({
		input: removeTotpSchema,
		run: async ({ input }) => {
			await requirePersonSession();
			await callSessionPolicyEndpoint("/alethia/second-factor/totp/remove", { code: input.code });
			return { removed: true as const };
		},
	})(raw);
}
