// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE SHELL'S READS ON A SELF-MANAGED INSTANCE THAT SELLS NOTHING.
//
// Every `/{org}` page's chrome — the project switcher, the bell, the recent-jobs feed and its
// toasts — is fed by reads of the read router: `workspace.projects`, `workspace.recentJobs`,
// `workspace.supportCases`, `approvals.bell` and the bell's read mark `notifications.mark`. On the sandbox all four answered 500 on every page
// load while the page itself rendered, so nothing on screen said the shell was broken, and the
// layout's server prefetch dropped its own failure without a word. A self-hosted install has no
// Stripe key and no BILLING_PROVIDER, and that configuration was the first suspect: if it 500s the
// shell, every self-hoster's sidebar, bell and job feed is broken and no gate would say so.
//
// This leg (`audit`, release-gate.yml) is exactly that configuration — `next start`, self-managed,
// no billing capability — so this is where the claim is measured:
//   · each of these reads answers 200 when asked directly, as the browser asks; and
//   · loading the org overview produces no 5xx from the read router at all, for any procedure.
// A 500 answers with a reference (`ref`, lib/rpc/unexpected-error.ts); it is in the failure message,
// and the console's `[rpc] unexpected error ref=…` log line carries the same one.

import { expect, test } from "@playwright/test";
import { untilPageHydrated } from "../helpers/hydration";
import { waitForShell } from "../helpers/shell";
import { resolveOrgSlug } from "./context";

/** The read router procedures the shell chrome fetches, as their URL paths. */
const SHELL_READS = ["workspace/projects", "workspace/recentJobs", "workspace/supportCases", "approvals/bell", "notifications/mark"];

test.describe("the shell's reads on a self-managed instance with no billing", () => {
	test("each shell read answers, and an org page load sees no 5xx from the read router", async ({ page }) => {
		// The configuration IS the subject: a leg that started selling would pass this for the wrong reason.
		expect(process.env.ALETHIA_DEPLOYMENT_MODE ?? "", "this leg runs self-managed").not.toBe("hosted");
		expect(process.env.STRIPE_SECRET_KEY ?? "", "this leg has no Stripe key").toBe("");
		expect(process.env.BILLING_PROVIDER ?? "", "this leg selects no billing provider").toBe("");

		const serverErrors: string[] = [];
		page.on("response", (response) => {
			if (response.url().includes("/~/rpc/") && response.status() >= 500) {
				serverErrors.push(`${response.status()} ${response.request().method()} ${response.url()}`);
			}
		});

		const orgSlug = await resolveOrgSlug(page);
		await page.goto(`/${orgSlug}`);
		// NOT `networkidle`: the shell holds a live change stream open, so the network never idles.
		// The chrome painted and hydrated is the point after which the client's own reads have fired.
		await waitForShell(page);
		await untilPageHydrated(page);

		for (const read of SHELL_READS) {
			const response = await page.request.get(`/${orgSlug}/~/rpc/${read}`);
			expect(response.status(), `${read} answered ${response.status()}: ${await response.text()}`).toBe(200);
		}
		expect(serverErrors, "5xx answers from the read router during the page load").toEqual([]);
	});
});
