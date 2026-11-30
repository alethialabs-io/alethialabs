// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Sign-in and sign-up by email code, declared for the wizard engine (`lib/wizard/`) as a page of
// four steps (#6953): `?step=providers|email|code|no-account`.
//
// What the engine gives the form:
//   - the step in the URL, so browser Back moves between steps and a refresh stays where it was;
//   - one react-hook-form for the address and the code;
//   - the irreversible gate on `email`: sending a code cannot be undone, so only the server's
//     answer (this tab's record of it, `sent-code.ts`) moves the form past the email step, and a
//     refresh or Back never sends a second code. The gate is REVISITABLE: the email step may be shown
//     again (Back, "Use a different email"), and Continue there with the address the code went to
//     moves on to the code field without sending. A different address is a new send.
//
// `code` and `no-account` both follow `email`; which one the gate continues at is the server's
// answer (`requestEmailCode`). The form moves between them with `goTo`, not `back()`, because the
// step before `no-account` is `email`, not `code`.
//
// The code's six-digit rule is checked by the form before it verifies, not by the step's schema: a
// step schema that failed on an empty code would stop a URL from landing on `no-account`, which
// comes after it.
//
// No draft: the person is signed out (`viewerId: null`), and an address is not kept for them.
// `tests/lib/wizard/definitions.test.ts` holds this file to the engine's rules.

import { z } from "zod";
import { defineWizard } from "@/lib/wizard/define";
import { SETTLE_FAILED_MESSAGE } from "@/lib/wizard/steps";
import type { Settlement, WizardDefinition } from "@/lib/wizard/types";

/** The wizard's id. A page wizard's id never reaches the URL; only `?step=` does. */
const SIGN_IN_WIZARD_ID = "sign-in";

/** The step ids, as they appear in `?step=`. `code` is also what A-25's `?email=…&step=code` names. */
export const SIGN_IN_STEPS = {
	providers: "providers",
	email: "email",
	code: "code",
	noAccount: "no-account",
} as const;

/** The form's values as typed. */
export interface SignInValues {
	email: string;
	/** The six digits, as typed or pasted. */
	code: string;
}

/** The email step's one field. `type="email"` and `required` stay on the input as well. */
export const emailStepSchema = z.object({
	email: z.string().trim().email("Enter a valid email address."),
});

/** What a code must be before it is sent to verify: exactly six digits. */
export const codeSchema = z.object({ code: z.string().regex(/^\d{6}$/) });

/** The submit contract. The form never submits through the engine: verifying is its own call. */
const signInSchema = z.object({ email: z.string(), code: z.string() });

/**
 * The sign-in wizard with `settle` as the email step's gate. The form passes one that reads this
 * tab's record of the server's answer for the address in the field; see the header.
 */
export function defineSignInWizard(
	settle: () => Promise<Settlement>,
): WizardDefinition<SignInValues, z.output<typeof signInSchema>> {
	return defineWizard<SignInValues, z.output<typeof signInSchema>>({
		id: SIGN_IN_WIZARD_ID,
		presentation: "page",
		schema: signInSchema,
		steps: [
			{ id: SIGN_IN_STEPS.providers, label: "Sign-in options", fields: [], schema: z.object({}) },
			{
				id: SIGN_IN_STEPS.email,
				label: "Email",
				fields: ["email"],
				schema: emailStepSchema,
				gate: { kind: "irreversible", settle, revisitable: true },
			},
			{ id: SIGN_IN_STEPS.code, label: "Code", fields: ["code"], schema: z.object({ code: z.string() }) },
			{ id: SIGN_IN_STEPS.noAccount, label: "No account", fields: [], schema: z.object({}) },
		],
		draft: null,
	});
}

/**
 * The definition with a gate that cannot answer, for the definitions test. Its `settle()` says the
 * check failed — never "not started" — so nothing built on it alone could send a code.
 */
export const signInWizard = defineSignInWizard(() =>
	Promise.resolve({ kind: "unknown", message: SETTLE_FAILED_MESSAGE }),
);
