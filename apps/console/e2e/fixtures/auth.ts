// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Hermetic e2e auth via the real email-OTP flow (password auth was removed). A unique email per
// run keeps each run deterministic: a fresh signup → onboarding → a brand-new org. The 6-digit
// code is scraped from the console's stdout log (see helpers/otp) — no real email, no OAuth, no
// external service. Selectors come from components/auth/auth-form.tsx + onboarding-form.tsx.
//
// Requires the console running with SES unconfigured so the OTP is logged (local: `pnpm dev:up`;
// CI: the e2e-browser job boots `next start` and tees stdout to $DEV_CONSOLE_LOG).

import { ACCEPTANCE_LABELS } from "@repo/legal/documents";
import { CONSENT_LABELS } from "@repo/privacy/consent";
import path from "node:path";
import { test as base, expect, type Page } from "@playwright/test";
import { logCursor, waitForOtp } from "../helpers/otp";

/** Reusable persona storage state produced by auth.setup.ts (gitignored). */
export const STORAGE_STATE = path.join(__dirname, "..", ".auth", "persona.json");

/**
 * Signs a brand-new account in via email-OTP and completes onboarding on the free (Hobby) plan,
 * landing on the new org's overview. Returns the account email + resolved org slug. This is the
 * shared building block for both the hero spec (which drives it live as step 1 of the demo) and
 * the storageState setup.
 */
export async function signUpWithOtp(page: Page): Promise<{ email: string; orgSlug: string }> {
	const email =
		process.env.TEST_USER_EMAIL ??
		`e2e-${Date.now()}-${Math.floor(Math.random() * 1e6)}@alethia.test`;
	// Capture the log size BEFORE requesting a code so we never read an earlier run's code.
	const cursor = await logCursor();

	await page.goto("/signup");
	// A fresh browser must make an explicit privacy choice before the product journey.
	// Keep E2E telemetry off and persist the same first-party decision a user would make.
	// Located by the exported constant, not a literal: this locator broke silently when the button
	// was relabelled for consent v2, and a 5s timeout in the hero path was the first anyone knew.
	const rejectTelemetry = page.getByRole("button", {
		name: CONSENT_LABELS.reject,
		exact: true,
	});
	await rejectTelemetry.waitFor({ state: "visible", timeout: 5_000 });
	await rejectTelemetry.click();

	// Step 1 (provider grid) → choose email. Step 2 → enter the email + request the code. Both
	// steps surface exactly one "Continue with email" button, so the sequence is unambiguous.
	await page.getByRole("button", { name: /continue with email/i }).click();
	await page.locator("#email").fill(email);
	// ENTER, not the button: the way most people submit a one-field form, and the way the prod
	// regression of 2026-12-21 was seen ("We sent a 6-digit code to ." with the address missing).
	await page.locator("#email").press("Enter");

	// The code step names the address the code went to — in the real router, not a test double.
	await expect(page).toHaveURL(/[?&]step=code\b/);
	await expect(page.getByText(/we sent a 6-digit code to/i)).toContainText(email);
	// And the address never rides in the URL (#9656).
	expect(page.url()).not.toContain(encodeURIComponent(email));
	expect(page.url()).not.toContain(email);

	// Step 3: the 6-box input-otp exposes one hidden numeric input (data-input-otp) that drives the
	// slots and auto-submits via onComplete once all six digits are present.
	const code = await waitForOtp(cursor, { email });
	await page.locator("input[data-input-otp]").first().fill(code);

	// New accounts land on /onboarding (gated on onboardingCompletedAt): one card, the org's name
	// prefilled, its address and the terms box (first-run redraw 2026-12-29). Every org starts on
	// Hobby. Name it, tick the box and Continue → the new-project screen, /{slug}/~/new (WIZ-W6).
	// A unique org name → unique slug, so repeat runs against a shared DB (and a setup + hero run
	// in one invocation) never collide on the globally-unique org slug.
	const orgName = `E2E ${email.split("@")[0]}`;
	await page.waitForURL(/\/onboarding/, { timeout: 30_000 });
	await page.locator("#org-name").fill(orgName);

	// The terms acceptance (#2372) is one unticked box on the onboarding form for a new account
	// (WIZ-W6) — walked exactly as a person would rather than seeding an acceptance row, which would
	// leave the acceptance itself never exercised in a browser. The box starts UNTICKED; that is the
	// whole point of a clickwrap, so the fixture asserts it rather than clicking straight through.
	//
	// Located by the exported constants, not literals, for the reason CONSENT_LABELS records above.
	const terms = page.getByRole("checkbox", { name: new RegExp(ACCEPTANCE_LABELS.checkboxPrefix, "i") });
	await expect(terms).not.toBeChecked();
	await terms.click();
	await page.getByRole("button", { name: /^continue$/i }).click();

	// Onboarding hands off to /{slug}/~/new. The first segment must NOT be one of the public routes:
	// `/accept-terms` and `/dashboard` were learned the hard way, when a matcher that only excluded
	// the auth routes resolved "accept-terms" or "dashboard" as the org slug — and the run then failed
	// three steps later at `connect a cloud`, nowhere near the cause.
	await page.waitForURL(
		(url) =>
			/^\/[^/]+\/~\/new$/.test(url.pathname) &&
			!/^\/(signup|onboarding|login|accept-terms|dashboard)\//.test(url.pathname),
		{ timeout: 30_000 },
	);
	const orgSlug = new URL(page.url()).pathname.replace(/^\//, "").replace(/\/.*$/, "");
	expect(orgSlug, "resolved a non-empty org slug after onboarding").toBeTruthy();
	return { email, orgSlug };
}

/** Fixtures: an authenticated page already inside its fresh org, plus the resolved org slug. */
export const test = base.extend<{ authedPage: Page; orgSlug: string }>({
	orgSlug: async ({ page }, use) => {
		const { orgSlug } = await signUpWithOtp(page);
		await use(orgSlug);
	},
	authedPage: async ({ page, orgSlug }, use) => {
		expect(orgSlug).toBeTruthy();
		// Onboarding hands a new org to the new-project screen (WIZ-W6); the specs on this fixture
		// start from the org's home, as they did when onboarding landed there.
		await page.goto(`/${orgSlug}`);
		await page.waitForURL((url) => url.pathname === `/${orgSlug}`, { timeout: 30_000 });
		await use(page);
	},
});

export { expect } from "@playwright/test";
