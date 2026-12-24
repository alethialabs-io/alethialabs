// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The welcome email is the first thing a new account reads about the product. It named three of the
// five clouds the console offers, sent the reader to "walk the guided sections" (a create flow that
// no longer exists), and said deploys happen from the terminal only.

import { render } from "@react-email/components";
import { describe, expect, it } from "vitest";
import { WelcomeEmail } from "@/emails/welcome";
import { CLOUD_AVAILABILITY, CONNECTABLE_CLOUDS, PROVIDERS } from "@/lib/cloud-providers/generated/catalog";

/** The email as plain text, with the renderer's line wrapping folded back into single spaces. */
async function plainText(): Promise<string> {
	const text = await render(WelcomeEmail({ consoleUrl: "https://console.test" }), { plainText: true });
	return text.replace(/\s+/g, " ");
}

describe("the welcome email", () => {
	it("names every cloud the release offers, and none it hides", async () => {
		const text = await plainText();
		for (const slug of CONNECTABLE_CLOUDS) {
			const name = PROVIDERS[slug].shortName;
			if (CLOUD_AVAILABILITY[slug] === "available") expect(text).toContain(name);
			else expect(text).not.toMatch(new RegExp(`\\b${name}\\b`));
		}
	});

	it("describes the console's create → plan → deploy path, not the retired guided sections", async () => {
		const text = await plainText();
		expect(text).not.toMatch(/guided sections/i);
		expect(text).toContain("Run a plan");
		expect(text).toContain("console or the terminal");
		expect(text).toContain("https://console.test");
	});
});
