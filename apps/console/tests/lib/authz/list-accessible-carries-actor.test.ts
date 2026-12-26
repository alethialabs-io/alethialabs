// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The PDP wrapper (lib/authz/scope-ceiling.ts) narrows `listAccessible` to the credential limit the
// ACTOR carries (`Actor.ceiling`). A caller that rebuilds the actor as `{ userId, orgId }` before
// asking hands the wrapper an actor with no limit, and gets the person's answer for a limited
// credential — with nothing about the call looking wrong. So a hand-built actor object passed to
// `listAccessible` is a closed list, and this file is the list.
//
// BOUNDARY, stated so a green is not read as more than it is:
// - It reads every .ts/.tsx file under apps/console/{app,lib,components,hooks} and ee/src, skipping
//   node_modules and *.test.* files. Production code anywhere else in the repo is not read.
// - It matches `listAccessible(` followed (whitespace aside) by `{` — an object literal as the first
//   argument. An actor rebuilt into a VARIABLE first and passed by name is not seen; neither is a
//   spread of the actor (`{ ...actor }`), which keeps the limit and is fine.
// - lib/jobs/visibility.ts is the one allowed site: it asks the engine about the person on purpose,
//   to memoize per render, and applies `filterToCeiling` to that answer itself
//   (tests/lib/jobs/visibility.test.ts proves the narrowing).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withScopeCeiling } from "@/lib/authz/scope-ceiling";
import type { Pdp, ResolvedScope } from "@/lib/authz/types";

vi.mock("server-only", () => ({}));

const CONSOLE = resolve(__dirname, "../../..");
const REPO = resolve(CONSOLE, "../..");
const ROOTS = ["app", "lib", "components", "hooks"].map((d) => join(CONSOLE, d)).concat(join(REPO, "ee/src"));
const ALLOWED = ["apps/console/lib/jobs/visibility.ts"];
const HAND_BUILT = /\blistAccessible\(\s*\{(?!\s*\.\.\.)/;

/** Every production .ts/.tsx file under `dir`, recursively (no node_modules, no tests). */
function sources(dir: string): string[] {
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return [];
	}
	return entries.flatMap((name) => {
		if (name === "node_modules") return [];
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return sources(path);
		return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
	});
}

describe("listAccessible is handed the actor itself, so the credential limit reaches the PDP", () => {
	it("the premise: the wrapper narrows by the limit the actor carries, and a rebuilt actor carries none", async () => {
		const engine: Pdp = {
			can: async () => ({ allowed: true }),
			enforce: async () => undefined,
			bulkCheck: async (_actor, checks) => checks.map(() => ({ allowed: true })),
			listAccessible: async () => ["p-1", "p-2"],
		};
		const pdp = withScopeCeiling(engine);
		const actor: ResolvedScope = { userId: "u-1", orgId: "o-1", ceiling: { scopes: ["read"], projectIds: ["p-1"] } };
		expect(await pdp.listAccessible(actor, "view", "project")).toEqual(["p-1"]);
		expect(await pdp.listAccessible({ userId: actor.userId, orgId: actor.orgId }, "view", "project")).toEqual(["p-1", "p-2"]);
	});

	it("the walk reads the tree (the PDP wrapper's own listAccessible is found)", () => {
		const files = ROOTS.flatMap(sources).map((p) => relative(REPO, p));
		expect(files).toContain("apps/console/lib/authz/scope-ceiling.ts");
	});

	it("the pattern matches the shape it exists to refuse, and not a spread", () => {
		expect(HAND_BUILT.test("getPdp().listAccessible({ userId, orgId }, \"view\", \"project\")")).toBe(true);
		expect(HAND_BUILT.test("getPdp().listAccessible(actor, \"view\", \"project\")")).toBe(false);
		expect(HAND_BUILT.test("getPdp().listAccessible({ ...actor, orgId }, \"view\", \"project\")")).toBe(false);
	});

	it("no production file but the memoized visibility helper hands it a hand-built actor", () => {
		const offenders = ROOTS.flatMap(sources)
			.filter((path) => HAND_BUILT.test(readFileSync(path, "utf8")))
			.map((path) => relative(REPO, path))
			.sort();
		expect(offenders).toEqual(ALLOWED);
	});
});
