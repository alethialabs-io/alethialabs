// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// scripts/paddle-checkout-style.ts against an in-memory sandbox account. Pinned: a LIVE key is refused
// before any request; `--plan` only reads; `--apply` PATCHes exactly PADDLE_CHECKOUT_STYLE and then
// reads back to an empty drift; the key never reaches the output.

import { describe, expect, it } from "vitest";
import { PADDLE_CHECKOUT_STYLE } from "../../lib/billing/checkout-theme";
import { parseStyleArgs, runCheckoutStyle, styleDrift, styleLeaves } from "../../scripts/paddle-checkout-style";
import type { FetchLike } from "../../scripts/paddle-setup";

const SANDBOX_KEY = "pdl_sdbx_apikey_secretvalue";

/** A sandbox account holding one checkout style; records every request. */
function account(initial: unknown) {
	let style: unknown = initial;
	const calls: { method: string; url: string }[] = [];
	const fetchImpl: FetchLike = async (url, init) => {
		calls.push({ method: init.method, url });
		if (init.method === "PATCH") style = JSON.parse(init.body ?? "{}");
		return { ok: true, status: 200, json: async () => ({ data: style }) };
	};
	return { fetchImpl, calls };
}

/** Runs the tool and collects its output. */
async function run(argv: string[], env: Record<string, string>, fetchImpl: FetchLike) {
	const out: string[] = [];
	const code = await runCheckoutStyle(argv, env, fetchImpl, (l) => out.push(l));
	return { code, text: out.join("\n") };
}

describe("styleDrift", () => {
	it("lists every desired leaf that is missing or different, and none when equal", () => {
		expect(styleDrift(PADDLE_CHECKOUT_STYLE)).toEqual([]);
		expect(styleDrift({})).toHaveLength(styleLeaves(PADDLE_CHECKOUT_STYLE).length);
		expect(styleDrift({ shared: { inputs: { height: "40px" } } })).toContain("shared.inputs.height: 40px → 36px");
	});

	it("compares a hex colour case-insensitively", () => {
		const echoed: unknown = JSON.parse(
			JSON.stringify(PADDLE_CHECKOUT_STYLE).replace(/#[0-9a-f]{6}/g, (h) => h.toUpperCase()),
		);
		expect(styleDrift(echoed)).toEqual([]);
	});
});

describe("runCheckoutStyle", () => {
	it("refuses a live key before any request", async () => {
		const { fetchImpl, calls } = account({});
		const { code, text } = await run(["--apply"], { PADDLE_API_KEY: "pdl_live_apikey_x" }, fetchImpl);
		expect(code).toBe(3);
		expect(calls).toEqual([]);
		expect(text).toContain("LIVE");
	});

	it("plans by reading only", async () => {
		const { fetchImpl, calls } = account({ shared: { inputs: { height: "40px" } } });
		const { code, text } = await run(["--plan"], { PADDLE_API_KEY: SANDBOX_KEY }, fetchImpl);
		expect(code).toBe(0);
		expect(calls.map((c) => c.method)).toEqual(["GET"]);
		expect(calls[0]?.url).toBe("https://sandbox-api.paddle.com/checkout-styles");
		expect(text).toContain("shared.inputs.height: 40px → 36px");
		expect(text).not.toContain(SANDBOX_KEY);
	});

	it("applies, then reads back to no drift", async () => {
		const { fetchImpl, calls } = account({});
		const { code, text } = await run(["--apply"], { PADDLE_API_KEY: SANDBOX_KEY }, fetchImpl);
		expect(code).toBe(0);
		expect(calls.map((c) => c.method)).toEqual(["GET", "PATCH", "GET"]);
		expect(text).toContain("✓ Applied");
		expect(text).not.toContain(SANDBOX_KEY);
	});

	it("prints the desired body without a key, and refuses to apply without one", async () => {
		const { fetchImpl, calls } = account({});
		expect((await run([], {}, fetchImpl)).text).toContain('"font_family"');
		expect((await run(["--apply"], {}, fetchImpl)).code).toBe(2);
		expect(calls).toEqual([]);
	});

	it("rejects an unknown flag", () => {
		expect(() => parseStyleArgs(["--live"])).toThrow(/Unknown flag/);
	});
});
