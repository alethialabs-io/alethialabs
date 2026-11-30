// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Open-core boundary guard (project 12, #8063): the AGPL core must NEVER import an optional
// package it does not ship. `@alethia/ee` may be named only by lib/enterprise.ts and the private
// hosted package `@alethia/hosted` only by lib/hosted.ts; each loader is allowlisted for ITS
// package only. The rule and the scanned roots (app, lib, components, hooks) live in
// scripts/lib/ee-boundary.mjs. Without this lint the boundary silently rots.

import { findBoundaryViolations, OPTIONAL_PACKAGES } from "./lib/ee-boundary.mjs";

const violations = findBoundaryViolations(".");

if (violations.length > 0) {
	console.error(
		"Open-core boundary violation — core must not import an optional package outside its loader " +
			`(${OPTIONAL_PACKAGES.map((p) => `${p.name} → ${p.loader}`).join(", ")}):`,
	);
	for (const v of violations) console.error(`  ${v}`);
	process.exit(1);
}

console.log(
	"OK — no core → @alethia/ee or @alethia/hosted imports outside their allowlisted loaders.",
);
