// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The site footer's link layout. The social accounts are icon links above the legal row, and no
// "updates" link leaves the site: the changelog used to point at GitHub's raw release list.

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SiteFooter } from "../src/site/site-footer";

const html = renderToStaticMarkup(<SiteFooter />);

describe("SiteFooter", () => {
	it("draws each social account as a labelled icon link that opens in a new tab", () => {
		for (const name of ["GitHub", "LinkedIn", "X", "YouTube"]) {
			expect(html).toContain(`aria-label="${name} (opens in a new tab)"`);
		}
	});

	it("no longer lists the social accounts as text links in a column", () => {
		expect(html).not.toMatch(/>LinkedIn</);
		expect(html).not.toMatch(/>YouTube</);
	});

	it("puts the icons above the copyright line", () => {
		const icons = html.indexOf("YouTube (opens in a new tab)");
		const copyright = html.indexOf("©");
		expect(icons).toBeGreaterThan(-1);
		expect(copyright).toBeGreaterThan(icons);
	});

	it("keeps releases and the changelog on this site", () => {
		expect(html).toContain('href="/releases"');
		expect(html).toContain('href="/news/changelog"');
		expect(html).not.toContain("github.com/alethialabs-io/alethialabs/releases");
	});
});
