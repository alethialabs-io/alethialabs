// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/billing/catalog-version-alert.ts: a catalog version this build does not know pages the operator
// once per plan and version, never blocks, and never throws.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/billing/operator-alert", () => ({ alertOperator: vi.fn(async () => true) }));

import {
	forgetReportedCatalogVersions,
	reportUnknownCatalogVersion,
	reportUnknownPlan,
} from "@/lib/billing/catalog-version-alert";
import { alertOperator } from "@/lib/billing/operator-alert";

beforeEach(() => {
	forgetReportedCatalogVersions();
	vi.mocked(alertOperator).mockClear();
});

describe("reportUnknownCatalogVersion", () => {
	it("raises the operator alert once per plan and version", () => {
		reportUnknownCatalogVersion("enterprise", "2");
		reportUnknownCatalogVersion("enterprise", "2");
		reportUnknownCatalogVersion("pro", "2");
		expect(alertOperator).toHaveBeenCalledTimes(2);
		expect(alertOperator).toHaveBeenCalledWith(
			expect.objectContaining({
				title: "Unknown plan catalog version",
				subject: { type: "catalog_version", id: "enterprise@2" },
			}),
		);
	});

	it("does not wait for the alert, and a failing alert does not throw", () => {
		vi.mocked(alertOperator).mockImplementationOnce(() => new Promise<boolean>(() => undefined));
		expect(reportUnknownCatalogVersion("pro", "9")).toBeUndefined();
	});
});

describe("reportUnknownPlan", () => {
	it("raises the operator alert once per plan name", () => {
		reportUnknownPlan("platinum");
		reportUnknownPlan("platinum");
		expect(alertOperator).toHaveBeenCalledTimes(1);
		expect(alertOperator).toHaveBeenCalledWith(
			expect.objectContaining({ title: "Unknown billing plan", subject: { type: "catalog_version", id: "plan:platinum" } }),
		);
	});
});
