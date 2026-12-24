// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The deploy path in Bulgarian: the sentences that used to be English inside a Bulgarian screen.
//   - the plan page's approval notice named the operation by its raw value, so a Bulgarian sentence
//     began with a lower-case English "deploy" and had no article; it now selects a worded form;
//   - the run menu, its toasts, the Deploy step and the "Deploy queued" toast are catalogue entries;
//   - onboarding's slug refusals are server sentences, so the action boundary says them in the
//     request's language, and the client's own slug rules are translated with the other schema
//     sentences. Their English is unchanged: it is `@repo/org-slug`'s, byte for byte.

import { createTranslator } from "next-intl";
import { describe, expect, it } from "vitest";
import {
	ORG_SLUG_INVALID_FORMAT_MESSAGE,
	ORG_SLUG_TOO_LONG_MESSAGE,
	orgSlugShapeRefusal,
} from "@repo/org-slug";
import { ONBOARDING_SCHEMA_MESSAGES } from "@/app/(public)/onboarding/onboarding.wizard";
import { EN_MESSAGES, MESSAGES } from "@/i18n/messages";
import { localizeSentence, sentence } from "@/i18n/sentences";

describe("the plan page's approval notice in Bulgarian", () => {
	const bg = createTranslator({ locale: "bg", messages: MESSAGES.bg, namespace: "jobs.approval" });
	const en = createTranslator({ locale: "en", messages: EN_MESSAGES, namespace: "jobs.approval" });

	it("words each operation, with its article, and never starts a sentence with the raw value", () => {
		expect(bg("approved", { operation: "deploy", ago: "" })).toMatch(/^Deploy-ят от този plan е одобрен\./);
		expect(bg("approved", { operation: "destroy", ago: "" })).toMatch(/^Destroy-ят от този plan е одобрен\./);
		expect(bg("startedTitle", { operation: "destroy" })).toBe("Одобрено — destroy-ят тръгна");
		expect(bg("viewJob", { operation: "deploy" })).toBe("Вижте job-а на deploy-я");
		for (const key of ["waiting", "approved", "rejected"] as const) {
			expect(bg(key, { operation: "deploy", ago: "" })).not.toMatch(/^deploy /);
		}
	});

	it("leaves the English as it was", () => {
		expect(en("approved", { operation: "deploy", ago: "" })).toBe(
			"The deploy from this plan was approved. Its job appears here when it starts.",
		);
	});
});

describe("the run menu and the Deploy step", () => {
	const bg = createTranslator({ locale: "bg", messages: MESSAGES.bg, namespace: "design" });
	const en = createTranslator({ locale: "en", messages: EN_MESSAGES, namespace: "design" });

	it("keeps the English the screens said", () => {
		expect(en("runMenu.trigger")).toBe("Run");
		expect(en("runMenu.queued.drift")).toBe("Drift detection queued");
		expect(en("reviewDeploy.queued")).toBe("Deploy queued");
		expect(en("review.deployStep")).toBe("Deploy");
	});

	it("says them in Bulgarian", () => {
		expect(bg("runMenu.heading")).toBe("Пуснете в тази среда");
		expect(bg("reviewDeploy.queued")).toBe("Deploy-ът е в опашката");
		expect(bg("reviewDeploy.waiting", { explanation: bg("reviewDeploy.waitingExplanation") })).not.toMatch(
			/It starts when a runner/,
		);
	});
});

describe("onboarding's slug refusals", () => {
	it("are server sentences whose English is the package's own", () => {
		expect(sentence("orgSlugTooLong")).toBe(ORG_SLUG_TOO_LONG_MESSAGE);
		expect(sentence("orgSlugInvalidFormat")).toBe(ORG_SLUG_INVALID_FORMAT_MESSAGE);
		expect(orgSlugShapeRefusal("Not A Slug")?.message).toBe(ORG_SLUG_INVALID_FORMAT_MESSAGE);
		expect(sentence("orgSlugReserved")).toBe("That slug is reserved — try another.");
		expect(sentence("orgSlugTaken")).toBe("That slug is taken — try another.");
	});

	it("are said in Bulgarian at the action boundary", () => {
		for (const key of ["orgSlugTooLong", "orgSlugInvalidFormat", "orgSlugReserved", "orgSlugTaken"] as const) {
			expect(localizeSentence(sentence(key), "bg")).not.toBe(sentence(key));
		}
	});

	it("the client's slug rules are schema sentences, so the form translates them", () => {
		expect(ONBOARDING_SCHEMA_MESSAGES.slugTooLong).toBe(ORG_SLUG_TOO_LONG_MESSAGE);
		expect(ONBOARDING_SCHEMA_MESSAGES.slugInvalidFormat).toBe(ORG_SLUG_INVALID_FORMAT_MESSAGE);
		const bg = createTranslator({ locale: "bg", messages: MESSAGES.bg, namespace: "onboarding.form.errors" });
		expect(bg("slugInvalidFormat")).toBe("Използвайте малки латински букви, цифри и тирета.");
	});
});
