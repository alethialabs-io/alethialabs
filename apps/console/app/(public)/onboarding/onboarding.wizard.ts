// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Post-signup onboarding, declared for the wizard engine (`lib/wizard/`) as ONE step (WIZ-W6, #6929).
//
// One question (first-run design 2026-12-29, `onboarding.html`): the organization's name, prefilled
// from the provisioned org (`firstOrgName` named it at sign-up), its address behind an Edit link, and
// the terms box. Every org starts on Hobby. The plan choice and the payer facts moved to purchase time
// (the Start Pro modal, `components/billing/start-pro-dialog.tsx`), asked once per organization there.
//
// What the engine gives it: a tab draft of the name and the address, so a reload or Back keeps what was
// typed; and a server refusal under the field it names (name, address, the terms box), and one that
// names no field shown above the button.
//
// What it does NOT take from the engine, on purpose: the irreversible gate's `settle()`. Where the
// setup stands is decided by the page, on the server, before this form renders at all
// (`resolveOnboarding` in `lib/auth/onboarding.ts`). The submit action asks the same question again
// before it writes.
//
// What the draft never keeps: the terms box (an acceptance restored ticked is an acceptance nobody
// gave). `tests/lib/wizard/definitions.test.ts` holds this file to the engine's rules.

import type { FieldPath } from "react-hook-form";
import {
	ORG_SLUG_INVALID_FORMAT_MESSAGE,
	ORG_SLUG_TOO_LONG_MESSAGE,
	orgSlugShapeRefusal,
} from "@repo/org-slug";
import { z } from "zod";
import { finishSlugDraft } from "@/lib/utils/slugify";
import { defineWizard } from "@/lib/wizard/define";

/** The sentence under an unticked terms box when the server has not said which documents it covers. */
export const TERMS_REQUIRED_FALLBACK = "Tick the box to accept the Terms of Service.";

/**
 * The English sentences the submit schema refuses with, keyed by their catalogue key under
 * `onboarding.form.errors`. The schema stays English (it is the contract the tests and the server
 * share); the form shows each one translated (`FieldError` in `components/auth/onboarding-form.tsx`).
 * The two address rules are `@repo/org-slug`'s own sentences, listed so they are translated too. A
 * server refusal arrives already in the request's language and is shown as given.
 */
export const ONBOARDING_SCHEMA_MESSAGES = {
	nameRequired: "Give it a name. You can change it later.",
	slugTooLong: ORG_SLUG_TOO_LONG_MESSAGE,
	slugInvalidFormat: ORG_SLUG_INVALID_FORMAT_MESSAGE,
} as const;

/** The form's values as typed. */
export interface OnboardingValues {
	name: string;
	/** The address (URL slug) as typed: a draft that may end in a hyphen until it is finished. */
	slug: string;
	/** The inline terms box. Starts unticked, always. */
	acceptTerms: boolean;
	/** Whether the server says the current terms are not yet accepted. Set by the page, never typed. */
	termsRequired: boolean;
}

/** The submit contract, with the rules that span fields. */
export const onboardingSchema = z
	.object({
		name: z.string().trim().min(2, ONBOARDING_SCHEMA_MESSAGES.nameRequired).max(200),
		slug: z.string().max(200),
		acceptTerms: z.boolean(),
		termsRequired: z.boolean(),
	})
	.superRefine((values, ctx) => {
		const slugProblem = orgSlugShapeRefusal(finishSlugDraft(values.slug));
		if (slugProblem) ctx.addIssue({ code: "custom", path: ["slug"], message: slugProblem.message });
		if (values.termsRequired && !values.acceptTerms) {
			ctx.addIssue({ code: "custom", path: ["acceptTerms"], message: TERMS_REQUIRED_FALLBACK });
		}
	});

/** The values once the submit schema has parsed them. */
export type OnboardingOutput = z.output<typeof onboardingSchema>;

/** The fields the one step owns, in the order they appear. `termsRequired` is owned but never shown. */
export const ONBOARDING_FIELDS: readonly FieldPath<OnboardingValues>[] = [
	"name",
	"slug",
	"acceptTerms",
	"termsRequired",
];

/** Onboarding as a one-step wizard: its submit contract, its step and its tab draft. */
export const onboardingWizard = defineWizard<OnboardingValues, OnboardingOutput>({
	id: "onboarding",
	presentation: "page",
	schema: onboardingSchema,
	steps: [
		{
			id: "organization",
			label: "Organization",
			fields: ONBOARDING_FIELDS,
			schema: onboardingSchema,
		},
	],
	draft: {
		// 2: the plan left the draft with the plan choice (2026-12-29); a v1 draft is discarded.
		version: 2,
		ttlMinutes: 24 * 60,
		schema: z.object({
			name: z.string().optional(),
			slug: z.string().optional(),
		}),
	},
});
