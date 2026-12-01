// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Paddle's INLINE checkout style as code (CHECKOUT_UI=paddle-inline prototype). The style is ONE object
// per Paddle account — the dashboard's Checkout › Checkout settings › Styling tab — read with
// `GET /checkout-styles` and written with a partial `PATCH /checkout-styles`
// (developer.paddle.com/api-reference/checkout-styles; API-key permissions checkout_settings.read /
// checkout_settings.write). The desired body is PADDLE_CHECKOUT_STYLE in lib/billing/checkout-theme.ts,
// mapped from packages/brand/src/tokens.css.
//
//   pnpm creds paddle-sandbox -- pnpm -C apps/console run paddle:checkout-style -- --plan
//   pnpm creds paddle-sandbox -- pnpm -C apps/console run paddle:checkout-style -- --apply
//
// `--plan` (the default) reads the account's style and prints every leaf that differs from the desired
// one; with no key it prints the desired body and stops. `--apply` sends the PATCH, reads the style back
// and fails unless nothing differs any more.
//
// SANDBOX ONLY. A live key is refused outright — there is no `--live`: the founder decides on
// 2026-12-10 whether this surface ships at all, and the live account's style is a decision for after
// that, not a flag on a prototype tool. Note the style also applies to EVERY inline checkout on that
// account (there is no per-checkout style; Paddle.js picks only `settings.theme`), and the overlay has
// its own, separate style settings this tool does not touch.
//
// Secrets: the key comes from PADDLE_API_KEY (set by `pnpm creds`) and is never printed.

import { pathToFileURL } from "node:url";
import { z } from "zod";
import { PADDLE_CHECKOUT_STYLE } from "../lib/billing/checkout-theme";
import { type FetchLike, PADDLE_API_BASE, type PaddleKeyEnv, resolveKey } from "./paddle-setup";

/** One leaf of a nested style object: its dotted path and value. */
export interface StyleLeaf {
	path: string;
	value: string | number | boolean;
}

/** Every scalar leaf of `obj`, as dotted paths (`modes.dark.inputs.border_color`). */
export function styleLeaves(obj: unknown, prefix = ""): StyleLeaf[] {
	if (typeof obj === "string" || typeof obj === "number" || typeof obj === "boolean") {
		return [{ path: prefix, value: obj }];
	}
	if (obj === null || typeof obj !== "object") return [];
	return Object.entries(obj).flatMap(([key, value]) => styleLeaves(value, prefix ? `${prefix}.${key}` : key));
}

/** The desired leaves whose current value differs (or is missing), as `path: current → desired` lines. */
export function styleDrift(current: unknown, desired: unknown = PADDLE_CHECKOUT_STYLE): string[] {
	const have = new Map(styleLeaves(current).map((leaf) => [leaf.path, leaf.value]));
	return styleLeaves(desired)
		.filter((leaf) => {
			const now = have.get(leaf.path);
			// Paddle may echo a colour in either case; a hex is compared case-insensitively.
			return typeof now === "string" && typeof leaf.value === "string"
				? now.toLowerCase() !== leaf.value.toLowerCase()
				: now !== leaf.value;
		})
		.map((leaf) => `${leaf.path}: ${String(have.get(leaf.path) ?? "(unset)")} → ${String(leaf.value)}`);
}

/** The flags this tool takes. */
export interface StyleArgs {
	apply: boolean;
}

/** Parses argv; throws on an unknown flag. */
export function parseStyleArgs(argv: string[]): StyleArgs {
	let apply = false;
	for (const a of argv) {
		if (a === "--apply") apply = true;
		else if (a === "--plan" || a === "--") continue;
		else throw new Error(`Unknown flag ${a}. Use --plan (default) or --apply.`);
	}
	return { apply };
}

const styleResponse = z.object({ data: z.unknown() });

/** Runs the tool; returns the process exit code. */
export async function runCheckoutStyle(
	argv: string[],
	env: PaddleKeyEnv,
	fetchImpl: FetchLike,
	log: (line: string) => void,
): Promise<number> {
	const args = parseStyleArgs(argv);
	const choice = resolveKey(env);
	if (!choice.ok) {
		if (args.apply) {
			log(`✗ ${choice.error}`);
			return 2;
		}
		log("No Paddle key — the desired checkout style (PATCH /checkout-styles body):");
		log(JSON.stringify(PADDLE_CHECKOUT_STYLE, null, 2));
		return 0;
	}
	if (choice.environment !== "sandbox") {
		log("✗ Refused: this is a LIVE Paddle key. This tool writes the SANDBOX account's checkout style only.");
		return 3;
	}
	const url = `${PADDLE_API_BASE.sandbox}/checkout-styles`;
	const headers = {
		Authorization: `Bearer ${choice.key}`,
		"Content-Type": "application/json",
		"Paddle-Version": "1",
	};

	/** Reads the account's current style. */
	async function read(): Promise<unknown> {
		const res = await fetchImpl(url, { method: "GET", headers });
		if (!res.ok) throw new Error(`Paddle GET /checkout-styles → ${res.status}`);
		return styleResponse.parse(await res.json()).data;
	}

	log(`Paddle SANDBOX · ${url}`);
	const drift = styleDrift(await read());
	if (drift.length === 0) {
		log("✓ The sandbox checkout style already matches PADDLE_CHECKOUT_STYLE.");
		return 0;
	}
	log(`${drift.length} setting(s) differ:`);
	for (const line of drift) log(`  ${line}`);
	if (!args.apply) {
		log("Plan only. Re-run with --apply to write them.");
		return 0;
	}
	const res = await fetchImpl(url, { method: "PATCH", headers, body: JSON.stringify(PADDLE_CHECKOUT_STYLE) });
	if (!res.ok) {
		const body: unknown = await res.json().catch(() => null);
		log(`✗ Paddle PATCH /checkout-styles → ${res.status}: ${JSON.stringify(body)}`);
		return 1;
	}
	const after = styleDrift(await read());
	if (after.length > 0) {
		log("✗ Applied, but these still differ on read-back:");
		for (const line of after) log(`  ${line}`);
		return 1;
	}
	log("✓ Applied. Open an inline checkout in sandbox (CHECKOUT_UI=paddle-inline) to see it.");
	return 0;
}

/** True when this file is the entry point (not imported by a test). */
function isEntryPoint(): boolean {
	const entry = process.argv[1];
	return entry !== undefined && import.meta.url === pathToFileURL(entry).href;
}

if (isEntryPoint()) {
	runCheckoutStyle(process.argv.slice(2), process.env, fetch, (line) => console.log(line))
		.then((code) => process.exit(code))
		.catch((err: unknown) => {
			console.error(`✗ paddle-checkout-style failed: ${err instanceof Error ? err.message : String(err)}`);
			process.exit(1);
		});
}
