// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Preview environments address while the page is not offered (previews-offered.ts): the trail
// names no "Preview" crumb — "Settings › Preview" over a not-found named a page that is not there
// (#10761 look) — and every other project trail is unchanged.

import { describe, expect, it } from "vitest";

import { isUnofferedPreviewPath, previewsOffered } from "@/components/settings/preview/previews-offered";
import { buildCrumbs } from "@/components/shell/breadcrumb-trail";

describe("the breadcrumb for the Preview environments address while previews are not offered", () => {
	it("is not offered today", () => {
		expect(previewsOffered()).toBe(false);
	});

	it("stops at Settings", () => {
		expect(buildCrumbs("/acme/web/settings/preview").map((c) => c.label)).toEqual(["Settings"]);
	});

	it("leaves every other project page's trail alone", () => {
		expect(buildCrumbs("/acme/web/settings/general").map((c) => c.label)).toEqual(["Settings", "General"]);
	});

	it.each(["/acme/web/settings/general", "/acme/web/settings/previews", "/acme/~/settings/preview", "/acme/web/environments"])(
		"%s is not the hidden address",
		(path) => {
			expect(isUnofferedPreviewPath(path)).toBe(false);
		},
	);

	it.each(["/acme/web/settings/preview", "/acme/web/settings/preview/"])("%s is", (path) => {
		expect(isUnofferedPreviewPath(path)).toBe(true);
	});
});
