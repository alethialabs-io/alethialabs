// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Preview environments page while it is not offered (components/settings/preview/previews-offered.ts):
// the proxy answers its address with the app's generic not-found page and status 404, signed in or
// out. Thrown from the page instead, the not-found landed in the project's boundary — "This project
// doesn't exist" about a project that does, under a "Settings › Preview" breadcrumb (#10761 look).

import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import { isUnofferedPreviewPath, previewsOffered } from "@/components/settings/preview/previews-offered";
import { proxy } from "@/proxy";

const SESSION = { cookie: "better-auth.session_token=s" };

/** A request for `path` with any extra headers. */
const at = (path: string, headers: Record<string, string> = {}) =>
	new NextRequest(new Request(`https://console.example.invalid${path}`, { headers }));

describe("the Preview environments address while previews are not offered", () => {
	it("is not offered today", () => {
		expect(previewsOffered()).toBe(false);
	});

	it.each(["/acme/web/settings/preview", "/acme/web/settings/preview/", "/acme/web/settings/preview?tab=x"])(
		"%s is the generic not-found page with status 404, signed out and signed in",
		async (path) => {
			for (const res of [await proxy(at(path)), await proxy(at(path, SESSION))]) {
				expect(res.status).toBe(404);
				// The not-found route (a trailing slash on the address is carried over, as Next does).
				expect(res.headers.get("x-middleware-rewrite")).toMatch(/^https:\/\/console\.example\.invalid\/_not-found\/?$/);
				expect(res.headers.get("location")).toBeNull();
			}
		},
	);

	it.each(["/acme/web/settings/general", "/acme/web/settings/previews", "/acme/~/settings/preview", "/acme/web/environments"])(
		"%s is left alone",
		(path) => {
			expect(isUnofferedPreviewPath(path)).toBe(false);
		},
	);
});
