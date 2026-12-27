// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Every mutating CLI route honours `Idempotency-Key` (CLI-L11b, #6932), and this file is what makes
// "every" true for routes not written yet. It reads the route files rather than importing them, and
// fails on:
//   · a POST, PUT, PATCH or DELETE under app/api/cli exported any way but `withCliIdempotency(…)`;
//   · `POST /api/jobs` — the route that queues PLAN, DEPLOY and DESTROY — not exported that way;
//   · one of the three places that resolve a CLI caller no longer taking the claim. The wrapper alone
//     stores nothing: the claim is taken where the caller is known (lib/cli/idempotency.ts header).
//
// The domain is the directory walk, not a hand-written list, so a new route is covered on arrival; the
// walk is asserted non-trivial so an empty glob cannot pass vacuously.

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../../..");
const MUTATING = ["POST", "PUT", "PATCH", "DELETE"] as const;

/** Every `route.ts` under `dir`, relative to the console root. */
function routeFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(path.join(ROOT, dir))) {
		const rel = path.join(dir, entry);
		if (statSync(path.join(ROOT, rel)).isDirectory()) out.push(...routeFiles(rel));
		else if (entry === "route.ts") out.push(rel);
	}
	return out;
}

/** The mutating methods a route file exports, and how each is exported. */
function mutatingExports(source: string): { method: string; wrapped: boolean }[] {
	const found: { method: string; wrapped: boolean }[] = [];
	for (const method of MUTATING) {
		const declared = new RegExp(`export\\s+(?:async\\s+)?(?:function|const|let|var)\\s+${method}\\b`).test(source);
		const reexported = new RegExp(`export\\s*\\{[^}]*\\b${method}\\b[^}]*\\}`).test(source);
		if (!declared && !reexported) continue;
		const wrapped = new RegExp(`export\\s+const\\s+${method}\\s*=\\s*withCliIdempotency\\(`).test(source);
		found.push({ method, wrapped: wrapped && !reexported });
	}
	return found;
}

describe("mutating CLI routes are exported through withCliIdempotency", () => {
	const files = routeFiles("app/api/cli");

	it("walks a non-trivial route tree", () => {
		const withMutations = files.filter((f) => mutatingExports(readFileSync(path.join(ROOT, f), "utf8")).length > 0);
		expect(withMutations.length).toBeGreaterThan(50);
	});

	it("leaves no mutating handler unwrapped", () => {
		const unwrapped = files.flatMap((f) =>
			mutatingExports(readFileSync(path.join(ROOT, f), "utf8"))
				.filter((e) => !e.wrapped)
				.map((e) => `${f} ${e.method}`),
		);
		expect(unwrapped).toEqual([]);
	});

	it("wraps POST /api/jobs, which queues PLAN, DEPLOY and DESTROY", () => {
		const exports = mutatingExports(readFileSync(path.join(ROOT, "app/api/jobs/route.ts"), "utf8"));
		expect(exports).toEqual([{ method: "POST", wrapped: true }]);
	});

	it("recognises an unwrapped export, so the checks above can fail", () => {
		expect(mutatingExports("export async function POST(req: Request) {}")).toEqual([{ method: "POST", wrapped: false }]);
		expect(mutatingExports("export const DELETE = handler;")).toEqual([{ method: "DELETE", wrapped: false }]);
		expect(mutatingExports("export { PATCH } from './x';")).toEqual([{ method: "PATCH", wrapped: false }]);
		expect(mutatingExports("export const PUT = withCliIdempotency(handlePut);")).toEqual([{ method: "PUT", wrapped: true }]);
	});
});

describe("every place that resolves a CLI caller takes the claim", () => {
	it.each([
		["lib/authz/guard.ts", "authorizeCli, authorizeCliQuiet and authorizeCliDeferred"],
		["lib/cli/providers.ts", "resolveCliProvider"],
		["app/api/jobs/route.ts", "POST /api/jobs"],
	])("%s (%s)", (file) => {
		expect(readFileSync(path.join(ROOT, file), "utf8")).toMatch(/await claimCliIdempotency\(/);
	});
});
