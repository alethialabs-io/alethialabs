// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/billing/sale-price-spec.ts: the terms a sold Price must carry are the catalog's, read once for both
// the console and `stripe:setup`; a Price that matches them passes and every single difference fails.

import { currentAiCatalogVersion, currentPlanCatalogVersion } from "@repo/plan-catalog";
import { describe, expect, it } from "vitest";
import { saleMismatch, saleSpec } from "@/lib/billing/sale-price-spec";
import { DESIRED_PRICES } from "../../../scripts/stripe-setup";
import { matching } from "./sale-price-fixtures";

describe("saleSpec reads the catalog version on sale now", () => {
	it("Pro's seat price, and its runner-minutes allowance and overage", () => {
		const pro = currentPlanCatalogVersion("pro");
		expect(saleSpec("pro")).toEqual({ kind: "flat", line: "pro", version: pro.version, usd: pro.price?.usd, eur: pro.price?.eur });
		expect(saleSpec("runner_minutes")).toEqual({
			kind: "meter",
			line: "runner_minutes",
			version: pro.version,
			included: pro.limits["runner.includedMinutes"],
			overageUsd: "1.2",
			overageEur: "1.1",
		});
	});

	it("the AI tiers", () => {
		for (const tier of ["ai_plus", "ai_max"] as const) {
			const v = currentAiCatalogVersion(tier);
			expect(saleSpec(tier)).toEqual({ kind: "flat", line: tier, version: v.version, usd: v.price.usd, eur: v.price.eur });
		}
	});

	it("stripe:setup creates exactly these terms (one reading of the catalog)", () => {
		const fromSetup = DESIRED_PRICES.map((d) =>
			d.kind === "flat"
				? { line: d.productTag, version: d.version, usd: d.usd, eur: d.eur }
				: { line: d.productTag, version: d.version, included: d.included, usd: d.overageUsd, eur: d.overageEur },
		);
		const fromSpec = DESIRED_PRICES.map((d) => {
			const spec = saleSpec(d.productTag);
			return spec.kind === "flat"
				? { line: spec.line, version: spec.version, usd: spec.usd, eur: spec.eur }
				: { line: spec.line, version: spec.version, included: spec.included, usd: spec.overageUsd, eur: spec.overageEur };
		});
		expect(fromSetup).toEqual(fromSpec);
	});
});

describe("saleMismatch", () => {
	it("passes a Price that matches, for every line", () => {
		for (const line of ["pro", "runner_minutes", "ai_plus", "ai_max"] as const) {
			expect(saleMismatch(matching("p", line), saleSpec(line))).toEqual([]);
		}
	});

	it("names each difference", () => {
		const base = matching("p", "pro");
		expect(saleMismatch({ ...base, metadata: { alethia_line: "pro" } }, saleSpec("pro"))).toEqual([
			"catalog version (none) ≠ 1",
		]);
		expect(saleMismatch({ ...base, unit_amount: 1 }, saleSpec("pro"))).toEqual(["USD 1 ≠ 2000"]);
		const meter = matching("m", "runner_minutes");
		expect(saleMismatch({ ...meter, metadata: { ...meter.metadata, alethia_eur_tiers: "x" } }, saleSpec("runner_minutes"))).toEqual([
			"EUR tiers differ",
		]);
	});
});
