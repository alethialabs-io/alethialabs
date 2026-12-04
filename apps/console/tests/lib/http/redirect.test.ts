// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #8785: `redirectToPath` writes a relative Location, so a redirect cannot carry the request's host —
// which behind the Cloudflare Tunnel is the standalone server's bind address, `0.0.0.0:3000`.

import { describe, expect, it } from "vitest";
import { redirectToPath } from "@/lib/http/redirect";

describe("redirectToPath", () => {
	it("answers the path itself as the Location, with no host", () => {
		const res = redirectToPath("/login?sso_error=unknown_org");
		expect(res.status).toBe(307);
		expect(res.headers.get("location")).toBe("/login?sso_error=unknown_org");
	});

	it("takes a 303", () => {
		expect(redirectToPath("/", 303).status).toBe(303);
	});

	it.each(["https://evil.example/x", "//evil.example/x", "/\\evil.example", "login", ""])(
		"refuses %j, which is not a same-origin path",
		(location) => {
			expect(() => redirectToPath(location)).toThrow(/same-origin path/);
		},
	);
});
