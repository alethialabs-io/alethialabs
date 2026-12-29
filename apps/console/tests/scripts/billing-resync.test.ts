// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// scripts/billing-resync.ts — the operator's re-sync of one subscription onto its billing row. Stripe and
// the sync are injected: these pin the command's decisions (when it refuses, what it calls, what it logs
// and the exit code). The row the sync writes for a re-sync with no event time is pinned against Postgres
// in tests/integration/billing-sync.test.ts.

import type Stripe from "stripe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main, type ResyncDeps, resync } from "@/scripts/billing-resync";

/** A subscription with one licensed line on `priceId`. */
function sub(priceId = "price_old", line?: string): Stripe.Subscription {
	const fixture: unknown = {
		id: "sub_1",
		status: "active",
		metadata: { organization_id: "org_1" },
		items: { data: [{ id: "si_1", price: { id: priceId, metadata: line ? { alethia_line: line } : {} } }] },
	};
	// The fixture carries only what the command reads; the test asserts on what it prints and calls.
	return fixture as Stripe.Subscription;
}

/** Deps that read `s` and answer `outcome`. */
function deps(s: Stripe.Subscription, outcome: "applied" | "ignored" | "unplaced"): ResyncDeps & {
	retrieve: ReturnType<typeof vi.fn>;
	sync: ReturnType<typeof vi.fn>;
} {
	return { retrieve: vi.fn(async () => s), sync: vi.fn(async () => outcome) };
}

afterEach(() => vi.restoreAllMocks());

describe("billing:resync", () => {
	it("refuses with no reason or no operator, before any Stripe read", async () => {
		const d = deps(sub(), "applied");
		const lines: string[] = [];
		expect(await resync({ subscriptionId: "sub_1", reason: " ", operator: "u" }, d, (l) => lines.push(l))).toMatchObject({
			kind: "refused",
		});
		expect(await resync({ subscriptionId: "sub_1", reason: "r", operator: undefined }, d, (l) => lines.push(l))).toMatchObject({
			kind: "refused",
		});
		expect(d.retrieve).not.toHaveBeenCalled();
		expect(d.sync).not.toHaveBeenCalled();
	});

	it("reads the subscription live and runs the sync with it, then writes the audit event", async () => {
		const s = sub("price_old", "pro");
		const d = deps(s, "applied");
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		const lines: string[] = [];
		const result = await resync({ subscriptionId: "sub_1", reason: "price tagged", operator: "op_1" }, d, (l) => lines.push(l));
		expect(result).toEqual({ kind: "synced", outcome: "applied" });
		expect(d.retrieve).toHaveBeenCalledWith("sub_1");
		expect(d.sync).toHaveBeenCalledWith(s);
		expect(lines[0]).toBe("sub_1: active, org org_1, prices price_old (pro)");
		const audit = JSON.parse(String(info.mock.calls[0]?.[0]));
		expect(audit).toEqual({
			event: "billing.subscription.resynced",
			subscription_id: "sub_1",
			org_id: "org_1",
			status: "active",
			outcome: "applied",
			operator: "op_1",
			reason: "price tagged",
		});
	});

	it("exits 0 only when applied; a still-unplaced price exits 1 and says to tag it", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const args = ["sub_1", "--reason", "r", "--operator", "op"];
		expect(await main(args, deps(sub(), "applied"))).toBe(0);
		expect(await main(args, deps(sub(), "ignored"))).toBe(1);
		expect(await main(args, deps(sub(), "unplaced"))).toBe(1);
		expect(log.mock.calls.flat().join("\n")).toContain("still on a price the console cannot place");
	});

	it("names a subscription missing from this account rather than failing opaquely", async () => {
		const missing = Object.assign(new Error("No such subscription"), { code: "resource_missing" });
		const d: ResyncDeps = { retrieve: vi.fn(async () => Promise.reject(missing)), sync: vi.fn() };
		const lines: string[] = [];
		const result = await resync({ subscriptionId: "sub_x", reason: "r", operator: "op" }, d, (l) => lines.push(l));
		expect(result.kind).toBe("refused");
		expect(lines.join("\n")).toContain("not found in this Stripe account");
		expect(d.sync).not.toHaveBeenCalled();
	});

	it("prints the usage and exits 1 with no subscription id", async () => {
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await main(["--reason", "r"], deps(sub(), "applied"))).toBe(1);
		expect(err).toHaveBeenCalledWith(expect.stringContaining("Usage: billing:resync"));
	});
});
