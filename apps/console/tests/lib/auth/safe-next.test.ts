// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The post-auth `next` validator (lib/auth/safe-next.ts). Two jobs: no open redirect, and never send
// someone who just signed in back to an auth page — which, for an alias like `/sign-up`, was the 404
// a new account landed on (prod, 2026-12-21).

import { describe, expect, it } from "vitest";

import { safeNext } from "@/lib/auth/safe-next";

describe("safeNext", () => {
	it.each([
		"/dashboard",
		"/acme",
		"/acme/web/prod?tab=jobs",
		"/invites/accept?token=abc",
		// Where an OAuth authorization resumes after sign-in: under /auth, and not an auth page.
		"/auth/oauth/consent?client_id=x",
		"/cli/login?device_code=ABCD",
		// A slug that merely starts like an auth page is an org.
		"/signups",
		"/login-help",
	])("keeps the same-origin path %s", (path) => {
		expect(safeNext(path)).toBe(path);
	});

	it.each([null, undefined, "", "dashboard", "https://evil.example", "//evil.example", "/\\evil.example", "/x\\y", "/a?u=http://b", "/a\r\nSet-Cookie: x", "/a\u007f"])(
		"refuses %j",
		(raw) => {
			expect(safeNext(raw)).toBeNull();
		},
	);

	it.each([
		"/signup",
		"/signup?next=%2Fdashboard",
		"/login",
		"/login/",
		"/login?email=a",
		"/login#top",
		"/auth/signin",
		"/sign-up",
		"/Sign-Up",
		"/register",
		"/sign-in",
		"/signin",
		"/log-in?next=/x",
	])("refuses the auth page %s, so the caller falls back to the console home", (path) => {
		expect(safeNext(path)).toBeNull();
		expect(safeNext(path) ?? "/dashboard").toBe("/dashboard");
	});
});
