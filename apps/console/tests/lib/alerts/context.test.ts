// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the pipeline adds to an event (lib/alerts/context.ts): the environment's stage and project
// when the site did not say them, and a link to the alert. A lookup that fails leaves the event as it
// was — an unnarrowed rule still matches it, a stage-narrowed one does not, which is the safe side.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: vi.fn(() => ({ baseURL: "https://console.test/" })) }));

import { alertsPageLink, enrichContext, environmentFacts } from "@/lib/alerts/context";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import { fakeDb } from "./fake-db";

/** Points the service database at a fake answering `results`. */
function useDb(results: readonly unknown[]) {
	const fake = fakeDb(results);
	vi.mocked(getServiceDb).mockReturnValue(fake.db as never);
	return fake;
}

beforeEach(() => vi.clearAllMocks());

describe("environmentFacts", () => {
	it("answers the environment's stage and project, or null when it is gone", async () => {
		useDb([[{ stage: "production", projectId: "p1" }]]);
		expect(await environmentFacts("e1")).toEqual({ stage: "production", projectId: "p1" });
		useDb([[]]);
		expect(await environmentFacts("e1")).toBeNull();
	});
});

describe("enrichContext", () => {
	it("leaves an event without an environment, or one that says both facts, untouched", async () => {
		const fake = useDb([]);
		const bare = { title: "t" };
		expect(await enrichContext(bare)).toBe(bare);
		const full = { title: "t", environment_id: "e1", environment_stage: "staging" as const, project_id: "p1" };
		expect(await enrichContext(full)).toBe(full);
		expect(fake.calls).toHaveLength(0);
	});

	it("fills in what the site did not say, keeping what it did", async () => {
		useDb([[{ stage: "production", projectId: "p1" }]]);
		expect(await enrichContext({ title: "t", environment_id: "e1", project_id: "mine" })).toEqual({
			title: "t",
			environment_id: "e1",
			environment_stage: "production",
			project_id: "mine",
		});
	});

	it("a missing environment or a failed lookup leaves the event as it was", async () => {
		const event = { title: "t", environment_id: "e1" };
		useDb([[]]);
		expect(await enrichContext(event)).toBe(event);
		useDb([new Error("db down")]);
		expect(await enrichContext(event)).toBe(event);
	});
});

describe("alertsPageLink", () => {
	it("links the org's Alerts page, opened on the alert when one is named", async () => {
		useDb([[{ slug: "acme" }]]);
		expect(await alertsPageLink("org-link-1", "a 1")).toBe("https://console.test/acme/~/alerts?alert=a%201");
		// The slug is cached: the second call reads nothing.
		const fake = useDb([]);
		expect(await alertsPageLink("org-link-1")).toBe("https://console.test/acme/~/alerts");
		expect(fake.calls).toHaveLength(0);
	});

	it("is undefined for an org with no slug, and when the lookup fails", async () => {
		useDb([[]]);
		expect(await alertsPageLink("org-link-2")).toBeUndefined();
		useDb([new Error("db down")]);
		expect(await alertsPageLink("org-link-3")).toBeUndefined();
		useDb([[{ slug: "acme" }]]);
		vi.mocked(getAuthConfig).mockImplementationOnce(() => {
			throw new Error("no config");
		});
		expect(await alertsPageLink("org-link-4")).toBeUndefined();
	});
});
