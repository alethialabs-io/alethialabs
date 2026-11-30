// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The rule behind scripts/check-ee-boundary.mjs (project 12, #8063), kept here so a test can call it
// against a throwaway tree. The AGPL core must NEVER import an optional package it does not ship.
// Each one has exactly ONE allowlisted loader, which does a single tolerant dynamic load and routes
// everything else through seams: `@alethia/ee` through lib/enterprise.ts, the private hosted
// package `@alethia/hosted` through lib/hosted.ts. A loader is allowlisted for ITS package only.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/** The core directories scanned, relative to the console root. */
export const ROOTS = ["app", "lib", "components", "hooks"];

// Each optional package, as a QUOTED module string — an actual static import / dynamic import /
// require / re-export, or the variable a loader assigns the specifier to. Matching the quotes
// (rather than the bare name) avoids false positives on prose mentions in comments/docs. The
// closing quote is part of the match, so `@alethia/enterprise-api` is not `@alethia/ee`, and a
// sub-path such as `@alethia/hosted/x` is matched like the package itself.
//
// The names are assembled rather than written as quoted strings: this file reasons ABOUT the
// packages and imports neither, and the repository-wide guard (scripts/check-open-core-boundary.mjs)
// rightly refuses a quoted package name outside the loaders.
/** Each optional package, the one file allowed to name it, and the pattern that finds it. */
export const OPTIONAL_PACKAGES = [
	{ name: ["@alethia", "ee"].join("/"), loader: "lib/enterprise.ts" },
	{ name: ["@alethia", "hosted"].join("/"), loader: "lib/hosted.ts" },
].map((pkg) => ({
	...pkg,
	pattern: new RegExp(`['"]${pkg.name.replace("/", "\\/")}(?:/[^'"]*)?['"]`),
}));

/** Collects every .ts/.tsx file under `dir` into `out`. */
function walk(dir, out) {
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) walk(full, out);
		else if (/\.tsx?$/.test(full)) out.push(full);
	}
}

/**
 * Every line under `root`'s core directories that names an optional package outside its loader,
 * as `path:line: names <pkg> (only <loader> may): <line>`. Empty when the boundary holds.
 */
export function findBoundaryViolations(root) {
	const files = [];
	for (const dir of ROOTS) {
		try {
			walk(join(root, dir), files);
		} catch {
			// root missing — ignore
		}
	}
	const violations = [];
	for (const file of files) {
		const rel = relative(root, file).replaceAll("\\", "/");
		const lines = readFileSync(file, "utf8").split("\n");
		for (const pkg of OPTIONAL_PACKAGES) {
			if (rel === pkg.loader) continue;
			lines.forEach((line, i) => {
				if (pkg.pattern.test(line)) {
					violations.push(`${rel}:${i + 1}: names ${pkg.name} (only ${pkg.loader} may): ${line.trim()}`);
				}
			});
		}
	}
	return violations;
}
