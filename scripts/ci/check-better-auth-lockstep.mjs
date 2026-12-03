#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// ONE BETTER-AUTH ACROSS THE WORKSPACE (#8332).
//
// Dependabot PR #8305 raised `better-auth` and three `@better-auth/*` plugins to 1.7.28 in
// apps/console but not in ee/package.json (peer `better-auth ^1.7.25`, `@better-auth/sso` pinned
// 1.7.25). The lock kept a second better-auth / `@better-auth/core` tree for `@alethia/ee`, which
// the console transpiles. The ee organization plugin from 1.7.25 then ran inside a 1.7.28
// `betterAuth()`, and `accept-invitation` 500'd (`TypeError: t is not a function`). Every PR check
// was green; only the merge queue's release-gate qa leg caught it.
//
// ── WHAT THIS ASSERTS ────────────────────────────────────────────────────────────────────────────
//
//   1. pnpm-lock.yaml resolves exactly ONE version of `better-auth` and exactly ONE of
//      `@better-auth/core`. That is the #8305 defect itself, whatever the manifests say.
//   2. Every other `@better-auth/*` package the lock names also resolves to exactly one version.
//      A second plugin tree is the same split one level down. Plugins need not share better-auth's
//      version (dev ran `@better-auth/oauth-provider` 1.7.27 under better-auth 1.7.25); they only
//      need one copy each.
//   3. Every manifest the lock lists as an importer (the `importers:` block — the lock's own
//      statement of the pnpm-workspace.yaml globs, ee/ included), in dependencies, devDependencies
//      and peerDependencies, declares a `better-auth` / `@better-auth/*` range that the ONE
//      resolved version of that package satisfies. This turns red the bump that moves one
//      manifest and leaves another behind, before any re-lock has had the chance to split the tree.
//
// ── HOW IT READS ─────────────────────────────────────────────────────────────────────────────────
//
// No YAML library is a root dependency and a de-hydrated worktree has no node_modules, so the lock
// is read as TEXT, like scripts/ci/check-react-pair.mjs, whose `importers` and `satisfies` it
// reuses. A reference is `name@version` anywhere in the file — a `packages:` key, a `snapshots:`
// key, or a peer suffix inside another key such as `(better-auth@1.7.25(...))` — where the name is
// not the tail of a longer name (`@better-auth/core@` is not `better-auth@`). That covers every
// resolved instance: pnpm writes each one as a key. The boundary: a reference whose version does
// not start with a digit (`link:`, `file:`, a git URL, an override selector) is a REFUSAL (exit 1),
// not a pass, and so is a manifest range form `satisfies` does not know.
//
// Usage:
//   node scripts/ci/check-better-auth-lockstep.mjs --self-test   # hermetic fixtures + mutations of the real lock (clean or not)
//   node scripts/ci/check-better-auth-lockstep.mjs               # live: pnpm-lock.yaml and the importers' manifests

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { importers, satisfies } from "./check-react-pair.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const LOCK = "pnpm-lock.yaml";
const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies"];
const ANCHORS = ["better-auth", "@better-auth/core"];

/**
 * Whether a package name belongs to the better-auth family.
 *
 * @param {string} name a package name
 * @returns {boolean}
 */
export function isFamily(name) {
	return name === "better-auth" || name.startsWith("@better-auth/");
}

/**
 * Every resolved version the lock names for each better-auth family package.
 *
 * @param {string} lock pnpm-lock.yaml text
 * @returns {Map<string, Set<string>>} package name → the distinct versions referenced
 * @throws on a reference whose version is not a plain registry version
 */
export function familyVersions(lock) {
	// Not preceded by a name character, `/`, `@` or `.`: `@better-auth/core@` is not `better-auth@`,
	// and `foo-better-auth@` is another package. The version runs to the first key delimiter.
	const re = /(?<![\w/@.-])(better-auth|@better-auth\/[a-z0-9][a-z0-9._-]*)@([^\s():'",]+)/g;
	/** @type {Map<string, Set<string>>} */
	const out = new Map();
	for (const m of lock.matchAll(re)) {
		const [, name, version] = m;
		if (!/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(version)) {
			throw new Error(`${LOCK} references ${name}@${version}, which is not a registry version this guard can compare`);
		}
		if (!out.has(name)) out.set(name, new Set());
		out.get(name)?.add(version);
	}
	return out;
}

/**
 * Every finding against one lockfile and its importers' manifests.
 *
 * @param {{ lock: string, manifests: Record<string, { [field: string]: unknown }> }} input
 *   `manifests` maps an importer key to its parsed package.json
 * @returns {string[]} findings; empty means clean
 * @throws when the input cannot be measured (no better-auth at all, an unknown range or version form)
 */
export function findings({ lock, manifests }) {
	const versions = familyVersions(lock);
	for (const a of ANCHORS) {
		if (!versions.has(a)) throw new Error(`${LOCK} references no ${a}@<version> at all. That is no measurement, not a clean one.`);
	}
	const out = [];
	for (const [name, set] of [...versions].sort(([a], [b]) => a.localeCompare(b))) {
		if (set.size > 1) {
			const why = ANCHORS.includes(name)
				? " A second tree means a plugin built for one release runs inside another's betterAuth() (#8305: accept-invitation 500'd)."
				: " A second plugin tree splits the family the same way one level down.";
			out.push(`${LOCK} resolves ${name} [${[...set].sort().join(", ")}]; exactly one is required.${why}`);
		}
	}

	for (const [dir, pkg] of Object.entries(manifests)) {
		for (const field of DEP_FIELDS) {
			const deps = pkg[field];
			if (!deps || typeof deps !== "object") continue;
			for (const [name, range] of Object.entries(deps)) {
				if (!isFamily(name) || typeof range !== "string") continue;
				const resolved = versions.get(name);
				if (!resolved) {
					out.push(`${dir}/package.json ${field}["${name}"] is \`${range}\`, but ${LOCK} resolves no ${name} at all. Re-lock with \`pnpm install\`.`);
					continue;
				}
				for (const v of resolved) {
					let ok;
					try {
						ok = satisfies(v, range);
					} catch (err) {
						throw new Error(`${dir}/package.json ${field}["${name}"]: ${err instanceof Error ? err.message : String(err)}`);
					}
					if (!ok) {
						out.push(
							`${dir}/package.json ${field}["${name}"] is \`${range}\`, which does not admit ${v}, the ${name} the workspace ` +
								`resolves. The better-auth family moves together in EVERY manifest that declares it (apps/console and ee/ at least).`,
						);
					}
				}
			}
		}
	}
	return out;
}

/**
 * Findings for a lock text against this repository's importer manifests.
 *
 * @param {string} lock pnpm-lock.yaml text
 * @returns {string[]} findings
 */
function live(lock) {
	/** @type {Record<string, { [field: string]: unknown }>} */
	const manifests = {};
	for (const dir of importers(lock)) {
		const path = resolve(ROOT, dir, "package.json");
		if (!existsSync(path)) throw new Error(`${LOCK} lists importer ${dir}, which has no package.json`);
		manifests[dir] = JSON.parse(readFileSync(path, "utf8"));
	}
	return findings({ lock, manifests });
}

/**
 * Hermetic fixtures, plus mutations of the real lockfile; the exit code is the result.
 *
 * @returns {boolean} true when every case passed
 */
function selfTest() {
	let fails = 0;
	/** @param {string} name @param {boolean} cond @param {string} [detail] */
	const ok = (name, cond, detail) => {
		if (cond) {
			console.log(`ok   ${name}`);
			return;
		}
		fails += 1;
		console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
	};
	/** @param {() => unknown} fn @returns {boolean} */
	const throws = (fn) => {
		try {
			fn();
			return false;
		} catch {
			return true;
		}
	};

	const core = (v) => `@better-auth/core@${v}(@better-auth/utils@0.5.1)`;
	const lock = (extra = "") =>
		[
			"lockfileVersion: '9.0'",
			"importers:",
			"  .: {}",
			"  apps/console:",
			"    dependencies:",
			"      better-auth:",
			"        specifier: ^1.7.28",
			"        version: 1.7.28(next@16.4.6)",
			"  ee:",
			"    dependencies:",
			"      '@better-auth/sso':",
			"        specifier: 1.7.28",
			"packages:",
			"  '@better-auth/core@1.7.28':",
			"  '@better-auth/sso@1.7.28':",
			"  '@better-auth/oauth-provider@1.7.27':",
			"  '@better-auth/utils@0.5.1':",
			"  better-auth@1.7.28:",
			"  foo-better-auth@9.9.9:",
			"snapshots:",
			`  '${core("1.7.28")}':`,
			`  '@better-auth/sso@1.7.28(${core("1.7.28")})(better-auth@1.7.28(next@16.4.6))':`,
			`  '@better-auth/oauth-provider@1.7.27(${core("1.7.28")})(better-auth@1.7.28(next@16.4.6))':`,
			"  better-auth@1.7.28(next@16.4.6):",
			extra,
		].join("\n");
	const manifests = (console_ = {}, ee = {}) => ({
		".": { devDependencies: {} },
		"apps/console": { dependencies: { "better-auth": "^1.7.28", "@better-auth/oauth-provider": "^1.7.27", ...console_ } },
		ee: { dependencies: { "@better-auth/sso": "1.7.28" }, peerDependencies: { "better-auth": "^1.7.28", ...ee } },
	});
	const run = (o) => findings({ lock: lock(), manifests: manifests(), ...o });

	ok("a consistent tree is clean", run({}).length === 0, run({}).join(" | "));
	ok("a plugin on its own version (oauth-provider 1.7.27) is clean", familyVersions(lock()).get("@better-auth/oauth-provider")?.size === 1);
	ok("`@better-auth/core@` and `foo-better-auth@` are not better-auth", [...(familyVersions(lock()).get("better-auth") ?? [])].join() === "1.7.28");

	// THE DEFECT, as #8305 wrote it: a second better-auth / core tree for ee.
	const split = run({
		lock: lock(`  '${core("1.7.25")}':\n  '@better-auth/sso@1.7.25(${core("1.7.25")})(better-auth@1.7.25(next@16.4.6))':\n  better-auth@1.7.25(next@16.4.6):\n`),
	});
	ok("MUTATION: a second better-auth tree is RED", split.some((f) => f.includes("better-auth [1.7.25, 1.7.28]")), split.join(" | "));
	ok("…and the second @better-auth/core is RED", split.some((f) => f.includes("@better-auth/core [1.7.25, 1.7.28]")), split.join(" | "));
	ok("…and the second plugin tree is RED", split.some((f) => f.includes("@better-auth/sso [1.7.25, 1.7.28]")), split.join(" | "));

	const coreOnly = run({ lock: lock(`  '${core("1.7.25")}':\n`) });
	ok("MUTATION: a second @better-auth/core alone is RED", coreOnly.length === 1 && coreOnly[0].includes("@better-auth/core ["), coreOnly.join(" | "));

	const peerOnly = run({ lock: lock(`  '@better-auth/mcp@1.7.28(better-auth@1.7.25(next@16.4.6))':\n`) });
	ok("MUTATION: a second better-auth that exists only as a peer suffix is RED", peerOnly.some((f) => f.includes("better-auth [1.7.25, 1.7.28]")), peerOnly.join(" | "));

	// The manifest half: one manifest moved, another left behind.
	const peerBehind = run({ manifests: manifests({}, { "better-auth": "~1.6.0" }) });
	ok("MUTATION: ee peer range that does not admit the resolved better-auth is RED", peerBehind.some((f) => f.includes('ee/package.json peerDependencies["better-auth"]')), peerBehind.join(" | "));
	const pinBehind = run({ manifests: { ...manifests(), ee: { dependencies: { "@better-auth/sso": "1.7.25" } } } });
	ok("MUTATION: ee plugin pinned to a version the lock does not resolve is RED", pinBehind.some((f) => f.includes('["@better-auth/sso"] is `1.7.25`')), pinBehind.join(" | "));
	const ahead = run({ manifests: manifests({ "better-auth": "^1.7.29" }) });
	ok("MUTATION: a manifest raised past the lock is RED", ahead.some((f) => f.includes("`^1.7.29`")), ahead.join(" | "));
	const absent = run({ manifests: manifests({ "@better-auth/passkey": "^1.7.28" }) });
	ok("MUTATION: a declared family package the lock never resolved is RED", absent.some((f) => f.includes("resolves no @better-auth/passkey")), absent.join(" | "));

	ok("no better-auth in the lock REFUSES", throws(() => findings({ lock: "importers:\n  .: {}\n", manifests: {} })));
	ok("a link:/file: better-auth REFUSES", throws(() => run({ lock: lock("  better-auth@link:../better-auth:\n") })));
	ok("an unknown range form REFUSES", throws(() => run({ manifests: manifests({ "better-auth": "1.7.x || 2" }) })));

	// Mutations of the REAL lock: the parser reads pnpm's actual key shapes, and one more copy is
	// caught. Whether the real tree is CLEAN is the live step's question, not this one's (#8492): a
	// self-test that asserts it goes red with every split lock and says nothing the live run did not.
	// So each mutation must ADD a finding the un-mutated lock does not already produce — on a lock
	// that is already split, "some finding mentions @better-auth/core" holds before the mutation.
	const realLock = readFileSync(resolve(ROOT, LOCK), "utf8");
	const before = new Set(live(realLock));
	/** @param {string} l a mutated lock @returns {string[]} the findings it adds */
	const added = (l) => live(l).filter((f) => !before.has(f));
	const B = [...(familyVersions(realLock).get("better-auth") ?? [])][0];
	const mutated = realLock.replace(`(better-auth@${B}(`, "(better-auth@0.0.1(");
	const addedB = added(mutated);
	ok(
		"MUTATION: the real lock with one peer better-auth moved is RED",
		mutated !== realLock && addedB.some((f) => f.includes("resolves better-auth [") && f.includes("0.0.1")),
		addedB.join(" | "),
	);
	const C = [...(familyVersions(realLock).get("@better-auth/core") ?? [])][0];
	const mutatedCore = realLock.replace(`(@better-auth/core@${C}(`, "(@better-auth/core@0.0.1(");
	const addedC = added(mutatedCore);
	ok(
		"MUTATION: the real lock with one peer @better-auth/core moved is RED",
		mutatedCore !== realLock && addedC.some((f) => f.includes("@better-auth/core [") && f.includes("0.0.1")),
		addedC.join(" | "),
	);

	console.log(fails === 0 ? "\ncheck-better-auth-lockstep self-test: all passed" : `\ncheck-better-auth-lockstep self-test: ${fails} FAILED`);
	return fails === 0;
}

/** Live run against the repository. */
function main() {
	const argv = process.argv.slice(2);
	if (argv.includes("--self-test")) process.exit(selfTest() ? 0 : 1);
	if (argv.length > 0) {
		console.error(`::error::check-better-auth-lockstep: unknown argument(s): ${argv.join(" ")}`);
		process.exit(2);
	}
	let out;
	try {
		out = live(readFileSync(resolve(ROOT, LOCK), "utf8"));
	} catch (err) {
		console.error(`::error::check-better-auth-lockstep: ${err instanceof Error ? err.message : String(err)}. That is no measurement, not a clean one.`);
		process.exit(1);
	}
	if (out.length > 0) {
		for (const f of out) console.error(`::error::check-better-auth-lockstep: ${f}`);
		process.exit(1);
	}
	console.log("check-better-auth-lockstep: one better-auth, one @better-auth/core, one copy of each plugin, and every manifest range admits it.");
}

if (import.meta.url === `file://${process.argv[1]}`) main();
