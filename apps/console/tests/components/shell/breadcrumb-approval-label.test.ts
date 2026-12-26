// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// A request's full review (approvals final design 2026-12-26 §7) has no page title: the breadcrumb
// names the request, and its "Approvals" crumb returns to the inbox WITH that request open. An access
// change's review lives under a `changes` directory that is not a page, so it mints no crumb.

import { describe, expect, it } from "vitest";
import { buildCrumbs, UNRESOLVED_APPROVAL_LABEL } from "@/components/shell/breadcrumb-trail";

const ID = "3f2b1a90-7c4d-4e8f-9a1b-2c3d4e5f6a7b";

describe("the full review's breadcrumb", () => {
	it("names a plan approval and returns to the inbox with it open", () => {
		const crumbs = buildCrumbs(`/acme/~/approvals/${ID}`, undefined, undefined, (id, kind) =>
			id === ID && kind === "approval" ? "Deploy · checkout-api / production" : undefined,
		);
		expect(crumbs).toEqual([
			{ label: "Approvals", href: `/acme/~/approvals?selected=${ID}` },
			{ label: "Deploy · checkout-api / production" },
		]);
	});

	it("names an access change, skipping the `changes` directory", () => {
		const crumbs = buildCrumbs(`/acme/~/approvals/changes/${ID}`, undefined, undefined, (_id, kind) =>
			kind === "access" ? "Enforced single sign-on" : undefined,
		);
		expect(crumbs).toEqual([
			{ label: "Approvals", href: `/acme/~/approvals?change=${ID}` },
			{ label: "Enforced single sign-on" },
		]);
	});

	it("an unresolved request reads 'Request', never its id", () => {
		const crumbs = buildCrumbs(`/acme/~/approvals/${ID}`);
		expect(crumbs.at(-1)).toEqual({ label: UNRESOLVED_APPROVAL_LABEL });
		expect(JSON.stringify(crumbs)).not.toContain(`"label":"${ID}"`);
	});

	it("the inbox itself is one crumb", () => {
		expect(buildCrumbs("/acme/~/approvals")).toEqual([{ label: "Approvals" }]);
	});
});
