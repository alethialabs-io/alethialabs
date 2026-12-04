// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The words of the self-hosted GitHub App setup (components/connectors/github-app-setup-copy.ts):
// every callback outcome has one sentence, values read from the address are untrusted, and the
// blocked-instance fix names the console's own setting.

import { describe, expect, it } from "vitest";
import {
	addressProblem,
	adminRequestMessage,
	parseDiscardedApp,
	parseRegistrationOutcome,
	registrationOutcomeSentence,
	webhookFailureSentence,
	webhookLabel,
} from "@/components/connectors/github-app-setup-copy";
import { REGISTRATION_OUTCOMES } from "@/lib/git/app-registration/callback";
import { webhookFailureReasonSchema } from "@/lib/git/app-registration/wire";

describe("github-app-setup-copy", () => {
	it("reads every callback outcome back from the address, and nothing else", () => {
		for (const outcome of REGISTRATION_OUTCOMES) expect(parseRegistrationOutcome(outcome)).toBe(outcome);
		for (const value of [null, "", "bound", "created ", "CREATED"]) expect(parseRegistrationOutcome(value)).toBeNull();
	});

	it("has one sentence for each outcome; only created and state_used read as good news", () => {
		for (const outcome of REGISTRATION_OUTCOMES) {
			const { tone, sentence } = registrationOutcomeSentence(outcome, { appName: "Alethia acme" });
			expect(sentence.length).toBeGreaterThan(10);
			expect(tone).toBe(outcome === "created" || outcome === "state_used" ? "success" : "error");
		}
	});

	it("names the App kept and the App to delete when a second one came back", () => {
		const { sentence } = registrationOutcomeSentence("already_registered", {
			existingName: "Alethia acme-2",
			existingBy: "@lee",
			discarded: "alethia-acme",
		});
		expect(sentence).toBe(
			"This instance already has a GitHub App, Alethia acme-2, created by @lee. The App you just created, alethia-acme, was not saved: delete it on GitHub.",
		);
	});

	it("shows a discarded App only in the shape GitHub writes slugs", () => {
		expect(parseDiscardedApp("alethia-acme")).toBe("alethia-acme");
		for (const value of [null, "", "Alethia acme", "<script>", "a/b", "-x"]) expect(parseDiscardedApp(value)).toBeNull();
	});

	it("names the setting that fixes an unusable address", () => {
		const { problem, fix } = addressProblem("not_https", "http://alethia.acme.internal:3000", "NEXT_PUBLIC_APP_URL");
		expect(problem).toContain("http://alethia.acme.internal:3000");
		expect(fix).toContain("NEXT_PUBLIC_APP_URL");
		expect(addressProblem("invalid_url", "", "NEXT_PUBLIC_APP_URL").fix).toBe("Set NEXT_PUBLIC_APP_URL and restart.");
	});

	it("explains every webhook failure reason", () => {
		for (const reason of webhookFailureReasonSchema.options) {
			const { problem, fix } = webhookFailureSentence(reason, "https://alethia.acme.com/api/webhooks/github");
			expect(problem.length).toBeGreaterThan(10);
			expect(fix.length).toBeGreaterThan(5);
		}
		expect(webhookLabel({ state: "verified", checkedAt: "2026-12-04T11:04:00Z" })).toBe("Webhook verified");
		expect(webhookLabel({ state: "failed", reason: "unreachable", statusCode: 0, checkedAt: "x" })).toBe("Webhook not reached");
	});

	it("writes the message a member copies for the admins", () => {
		expect(adminRequestMessage("https://alethia.acme.com/", "acme")).toBe(
			"Please set up the GitHub App for our Alethia instance: https://alethia.acme.com/acme/~/connectors?connect=github",
		);
	});
});
