#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Picks an e2e leg's region (and node size) from that cloud's capacity pool, scripts/e2e/region-pools.json.
 *
 * Why a pool. Every cloud documents a capacity refusal as "choose elsewhere": EKS names the zones
 * that have room, GCE's ZONE_RESOURCE_POOL_EXHAUSTED says "try another zone or region", and AKS's
 * AKSCapacityHeavyUsage says "the easiest and quickest solution is to try to deploy to a different
 * region". A leg pinned to one region turns every bad night there into a red. This is CAPZ's answer
 * (select_region over a weighted list) for the clouds whose own rotation does not exist yet; gcp
 * keeps its zone rotation (test/e2e/cmd/gcpzone).
 *
 * The pick is DETERMINISTIC on the seed (run id + attempt), so a re-run of the same attempt lands
 * where it did and a log can be reproduced, while consecutive nights spread over the pool.
 *
 * Usage (prints KEY=VALUE lines for $GITHUB_ENV; prints NOTHING for a cloud with no pool):
 *   resolve-region.mjs --provider azure --seed 123-1                    the run's region
 *   resolve-region.mjs --provider azure --seed 123-1 --pinned denmarkeast   a dispatch's own region
 *   resolve-region.mjs --provider azure --seed 123-1 --exclude swedencentral   the retry's region
 *   resolve-region.mjs --provider azure --seed 123-1 --dimension full   drop entries that skip `full`
 *   resolve-region.mjs --retry-allowed azure                            exit 0 when the pool retries
 *   resolve-region.mjs --self-test
 *
 * Exit codes: 0 ok (possibly nothing printed), 1 retry not allowed, 2 usage or pool error,
 * 3 no entry is left (after --exclude and --dimension; the caller must not run or retry there),
 * 4 the pinned region is a pool entry that skips this dimension (refused before any spend).
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const poolPath = join(dirname(fileURLToPath(import.meta.url)), "region-pools.json");
// Letters, digits and hyphens only — the value reaches a shell and $GITHUB_ENV. Upper case is
// allowed because Civo's region codes are upper case (FRA1, LON1; #10057).
const REGION_RE = /^[A-Za-z0-9-]+$/;
const SKU_RE = /^[A-Za-z0-9_.-]+$/;
// Clouds whose orphan discovery is REGIONAL (e2e-orphan-reaper.yml sweeps one region for them).
const REGIONAL_DISCOVERY = new Set(["aws", "alibaba"]);

/** FNV-1a 32-bit hash of a string: a stable, dependency-free seed → integer. */
export function fnv1a(s) {
	let h = 0x811c9dc5;
	for (const ch of Buffer.from(String(s), "utf8")) {
		h ^= ch;
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h >>> 0;
}

/** Validates the pool file's shape. Throws on anything a pick could misread. */
export function validatePools(pools) {
	if (!pools || typeof pools !== "object" || Array.isArray(pools)) throw new Error("pools must be an object keyed by cloud");
	for (const [cloud, pool] of Object.entries(pools)) {
		if (cloud.startsWith("$")) continue;
		if (typeof pool.rotate !== "boolean" || typeof pool.retry !== "boolean") throw new Error(`${cloud}: rotate and retry must be booleans`);
		if (!Array.isArray(pool.entries) || pool.entries.length === 0) throw new Error(`${cloud}: entries must be a non-empty list`);
		const seen = new Set();
		for (const e of pool.entries) {
			if (!REGION_RE.test(e?.region ?? "")) throw new Error(`${cloud}: bad region '${e?.region}'`);
			if (seen.has(e.region)) throw new Error(`${cloud}: region '${e.region}' listed twice (weight it instead)`);
			seen.add(e.region);
			if (!Number.isInteger(e.weight) || e.weight < 1) throw new Error(`${cloud}/${e.region}: weight must be an integer >= 1`);
			if (e.sku !== undefined && !SKU_RE.test(e.sku)) throw new Error(`${cloud}/${e.region}: bad sku '${e.sku}'`);
			if (e.skip_dimensions !== undefined) {
				if (!Array.isArray(e.skip_dimensions) || e.skip_dimensions.some((d) => typeof d !== "string" || !/^[a-z0-9-]+$/.test(d))) {
					throw new Error(`${cloud}/${e.region}: skip_dimensions must be a list of dimension names`);
				}
				if (typeof e.skip_why !== "string" || e.skip_why.trim() === "") throw new Error(`${cloud}/${e.region}: skip_dimensions needs a skip_why`);
			}
		}
		if (pool.entries.every((e) => (e.skip_dimensions ?? []).includes("floor"))) throw new Error(`${cloud}: every entry skips the floor`);
		if (pool.retry && pool.entries.length < 2) throw new Error(`${cloud}: retry=true needs a second entry to retry in`);
		if (REGIONAL_DISCOVERY.has(cloud) && pool.entries.length > 1) {
			throw new Error(`${cloud}: orphan discovery is regional, and e2e-orphan-reaper.yml sweeps one region — a second entry would be a region no reaper looks at`);
		}
	}
	return pools;
}

/** Weighted, seed-deterministic pick among entries. */
export function weightedPick(entries, seed) {
	const total = entries.reduce((n, e) => n + e.weight, 0);
	let at = fnv1a(seed) % total;
	for (const e of entries) {
		if (at < e.weight) return e;
		at -= e.weight;
	}
	return entries[entries.length - 1];
}

/**
 * Resolves one leg. Returns `{ region, sku }`, or null when the cloud has no pool (the caller keeps
 * its own default), or `{ none: true }` when --exclude leaves nothing.
 */
export function resolve(pools, { provider, seed, pinned, exclude, dimension }) {
	const pool = pools[provider];
	if (!pool) return null;
	const fits = (e) => !dimension || !(e.skip_dimensions ?? []).includes(dimension);
	if (pinned) {
		const hit = pool.entries.find((e) => e.region === pinned);
		if (hit && !fits(hit)) return { refused: true, region: pinned, why: hit.skip_why };
		return { region: pinned, sku: hit?.sku ?? "" };
	}
	const usable = pool.entries.filter(fits);
	if (exclude) {
		const rest = usable.filter((e) => e.region !== exclude);
		if (rest.length === 0) return { none: true };
		const e = weightedPick(rest, `${seed}/retry`);
		return { region: e.region, sku: e.sku ?? "" };
	}
	if (usable.length === 0) return { none: true };
	const e = pool.rotate ? weightedPick(usable, seed) : usable[0];
	return { region: e.region, sku: e.sku ?? "" };
}

/** Self-test. The exit code is the verdict. */
function selfTest() {
	let fail = 0;
	const ok = (name, cond) => {
		if (cond) console.log(`ok   ${name}`);
		else {
			fail++;
			console.error(`FAIL ${name}`);
		}
	};
	const throws = (name, fn) => {
		try {
			fn();
			ok(name, false);
		} catch {
			ok(name, true);
		}
	};
	const committed = validatePools(JSON.parse(readFileSync(poolPath, "utf8")));
	ok("the committed pool file validates", !!committed);
	const p = validatePools({
		x: { rotate: true, retry: true, entries: [{ region: "a", weight: 3 }, { region: "b", weight: 1, sku: "S1" }] },
		y: { rotate: false, retry: true, entries: [{ region: "p", weight: 1 }, { region: "q", weight: 9 }] },
		z: { rotate: false, retry: false, entries: [{ region: "only", weight: 1 }] },
	});
	ok("deterministic: the same seed picks the same region", resolve(p, { provider: "x", seed: "1-1" }).region === resolve(p, { provider: "x", seed: "1-1" }).region);
	const counts = { a: 0, b: 0 };
	for (let i = 0; i < 4000; i++) counts[resolve(p, { provider: "x", seed: `${i}-1` }).region]++;
	ok(`weights hold over many seeds (a=${counts.a}, b=${counts.b}, want ~3:1)`, counts.a > 2600 && counts.a < 3400 && counts.b > 600);
	ok("rotate=false always takes the first entry", Array.from({ length: 50 }, (_, i) => resolve(p, { provider: "y", seed: `${i}` }).region).every((r) => r === "p"));
	ok("an exclude never returns the excluded region", Array.from({ length: 200 }, (_, i) => resolve(p, { provider: "x", seed: `${i}`, exclude: "a" }).region).every((r) => r === "b"));
	ok("the excluded pick carries that entry's sku", resolve(p, { provider: "x", seed: "9", exclude: "a" }).sku === "S1");
	ok("an exclude that leaves nothing says so", resolve(p, { provider: "z", seed: "1", exclude: "only" }).none === true);
	ok("a pinned region is used verbatim, with its pool sku when it has one", resolve(p, { provider: "x", seed: "1", pinned: "b" }).sku === "S1");
	ok("a pinned region outside the pool is still used (a dispatch decides)", resolve(p, { provider: "x", seed: "1", pinned: "elsewhere" }).region === "elsewhere");
	ok("a cloud with no pool resolves to null (the caller keeps its default)", resolve(p, { provider: "gcp", seed: "1" }) === null);
	const c = validatePools({
		az: {
			rotate: true,
			retry: true,
			entries: [
				{ region: "se", weight: 3 },
				{ region: "dk", weight: 1, skip_dimensions: ["full"], skip_why: "priced over the ceiling" },
			],
		},
	});
	ok("a skipped entry is never picked for that dimension", Array.from({ length: 300 }, (_, i) => resolve(c, { provider: "az", seed: `${i}`, dimension: "full" }).region).every((r) => r === "se"));
	ok("...but still picked for another dimension", Array.from({ length: 300 }, (_, i) => resolve(c, { provider: "az", seed: `${i}`, dimension: "floor" }).region).includes("dk"));
	ok("the retry never lands on an entry that skips the dimension", resolve(c, { provider: "az", seed: "1", dimension: "full", exclude: "se" }).none === true);
	ok("the floor retry still goes there", resolve(c, { provider: "az", seed: "1", dimension: "floor", exclude: "se" }).region === "dk");
	ok("a pin on a skipped entry is refused for that dimension", resolve(c, { provider: "az", seed: "1", dimension: "full", pinned: "dk" }).refused === true);
	ok("...and allowed for another", resolve(c, { provider: "az", seed: "1", dimension: "floor", pinned: "dk" }).region === "dk");
	// Azure's full-bar ceiling is $650/mo (#9888), above denmarkeast's $605.76 max-config estimate, so
	// the full bar's capacity retry may land there when swedencentral is out of AKS capacity.
	ok("the committed azure pool retries the full bar outside swedencentral", ["denmarkeast", "spaincentral"].includes(resolve(committed, { provider: "azure", seed: "1", dimension: "full", exclude: "swedencentral" }).region));
	throws("refuses skip_dimensions without a skip_why", () => validatePools({ z: { rotate: true, retry: false, entries: [{ region: "a", weight: 1, skip_dimensions: ["full"] }] } }));
	throws("refuses a pool whose every entry skips the floor", () => validatePools({ z: { rotate: true, retry: false, entries: [{ region: "a", weight: 1, skip_dimensions: ["floor"], skip_why: "x" }] } }));
	throws("refuses retry=true with one entry", () => validatePools({ z: { rotate: false, retry: true, entries: [{ region: "a", weight: 1 }] } }));
	throws("refuses a duplicate region", () => validatePools({ z: { rotate: true, retry: false, entries: [{ region: "a", weight: 1 }, { region: "a", weight: 1 }] } }));
	throws("refuses a zero weight", () => validatePools({ z: { rotate: true, retry: false, entries: [{ region: "a", weight: 0 }] } }));
	throws("refuses a region with shell characters", () => validatePools({ z: { rotate: true, retry: false, entries: [{ region: "a;rm", weight: 1 }] } }));
	throws("refuses a second aws region while the reaper sweeps one", () => validatePools({ aws: { rotate: true, retry: false, entries: [{ region: "us-east-1", weight: 1 }, { region: "us-east-2", weight: 1 }] } }));
	console.log(fail === 0 ? "resolve-region self-test: all passed" : `resolve-region self-test: ${fail} failed`);
	return fail === 0 ? 0 : 1;
}

/** Reads `--flag value` from argv. */
function arg(name) {
	const i = process.argv.indexOf(name);
	return i >= 0 ? process.argv[i + 1] ?? "" : "";
}

function main() {
	if (process.argv.includes("--self-test")) return selfTest();
	let pools;
	try {
		pools = validatePools(JSON.parse(readFileSync(poolPath, "utf8")));
	} catch (e) {
		console.error(`::error::scripts/e2e/region-pools.json: ${e.message}`);
		return 2;
	}
	const retryFor = arg("--retry-allowed");
	if (retryFor) return pools[retryFor]?.retry === true ? 0 : 1;
	const provider = arg("--provider");
	const seed = arg("--seed");
	if (!provider || !seed) {
		console.error("usage: resolve-region.mjs --provider <cloud> --seed <run_id-attempt> [--pinned R | --exclude R] | --retry-allowed <cloud> | --self-test");
		return 2;
	}
	const pinned = arg("--pinned");
	const exclude = arg("--exclude");
	for (const [k, v] of [["--pinned", pinned], ["--exclude", exclude]]) {
		if (v && !REGION_RE.test(v)) {
			console.error(`::error::${k} '${v}' is not a region name`);
			return 2;
		}
	}
	const dimension = arg("--dimension");
	if (dimension && !/^[a-z0-9-]+$/.test(dimension)) {
		console.error(`::error::--dimension '${dimension}' is not a dimension name`);
		return 2;
	}
	const r = resolve(pools, { provider, seed, pinned, exclude, dimension });
	if (r === null) return 0;
	if (r.refused) {
		console.error(`::error::${provider} region ${r.region} is not used for dimension ${dimension}: ${r.why} (scripts/e2e/region-pools.json skip_dimensions)`);
		return 4;
	}
	if (r.none) return 3;
	console.log(`E2E_POOL_REGION=${r.region}`);
	console.log(`E2E_POOL_SKU=${r.sku}`);
	return 0;
}

process.exit(main());
