// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings › Connected agents moved onto Connectors as its Agents group (redesign 2026-12-26). The
// old route stays a redirect so the links already out there still land: on `?kind=agents`, with a
// `?selected=<grant>` opening that grant's manage window. A `selected` that is not a grant id is
// dropped rather than carried into the new URL.

import { beforeEach, describe, expect, it, vi } from "vitest";

const { redirect } = vi.hoisted(() => ({
	redirect: vi.fn((to: string): never => {
		throw new Error(`NEXT_REDIRECT ${to}`);
	}),
}));

vi.mock("next/navigation", () => ({ redirect }));
vi.mock("next-intl/server", () => ({ getTranslations: vi.fn(async () => (key: string) => key) }));

import ConnectedAgentsRedirect from "@/app/(private)/[org]/~/settings/connected/page";

/** Runs the route for `org` and `query`, and returns where it redirected. */
async function landing(org: string, query: Record<string, string | string[] | undefined>): Promise<string> {
	await expect(
		ConnectedAgentsRedirect({ params: Promise.resolve({ org }), searchParams: Promise.resolve(query) }),
	).rejects.toThrow("NEXT_REDIRECT");
	const to = redirect.mock.calls.at(-1)?.[0];
	if (typeof to !== "string") throw new Error("no redirect");
	return to;
}

beforeEach(() => {
	redirect.mockClear();
});

describe("/{org}/~/settings/connected", () => {
	it("lands on the Agents group of Connectors", async () => {
		expect(await landing("acme", {})).toBe("/acme/~/connectors?kind=agents");
	});

	it("carries ?selected=<grant> as that grant's manage window", async () => {
		const grant = "33333333-3333-4333-8333-333333333333";
		expect(await landing("acme", { selected: grant })).toBe(`/acme/~/connectors?kind=agents&connector=agent%3A${grant}`);
	});

	it("drops a selected value that is not a grant id", async () => {
		expect(await landing("acme", { selected: "../../evil" })).toBe("/acme/~/connectors?kind=agents");
		expect(await landing("acme", { selected: ["a", "b"] })).toBe("/acme/~/connectors?kind=agents");
	});
});
