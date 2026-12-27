// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// `authorizeCliDeferred` makes `authorizeCli`'s decision and records a DENIAL, but leaves the ALLOW to
// the route: the route records the event under its own name once the write has happened. A route that
// imports it and forgets to record writes no activity row and emits no action event for an allowed
// mutation, and nothing about the call would look wrong. So its production users are a closed list,
// and each must call `recordActivity`: adding a caller, or a caller dropping its record, is red here
// and has to be argued in a diff.
//
// BOUNDARY, stated so a green is not read as more than it is:
// - It reads every .ts/.tsx file under apps/console/{app,lib,components,hooks} and ee/src, skipping
//   node_modules and *.test.* files. Production code anywhere else in the repo is not read.
// - It matches the IDENTIFIER `authorizeCliDeferred` anywhere in a file, so a namespace import, a
//   re-export and a destructure all count. A caller that reached it without spelling the name is not
//   seen.
// - "Calls recordActivity" is a text match for `recordActivity(` in the caller's file. It proves the
//   call is present, not that it sits on every allowed path; the route's own tests answer that.
// - lib/authz/guard.ts, which defines it, is the one expected non-caller; the walk must find that
//   definition, so a walk that read nothing cannot pass.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const CONSOLE = resolve(__dirname, "../../..");
const REPO = resolve(CONSOLE, "../..");
const ROOTS = ["app", "lib", "components", "hooks"].map((d) => join(CONSOLE, d)).concat(join(REPO, "ee/src"));
const DEFINITION = "apps/console/lib/authz/guard.ts";
const ALLOWED = ["apps/console/app/api/cli/runners/[id]/rotate-token/route.ts"];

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

/** Repo-relative paths of the production files that name `authorizeCliDeferred`. */
function namers(): string[] {
	return ROOTS.flatMap(sources)
		.filter((path) => /\bauthorizeCliDeferred\b/.test(readFileSync(path, "utf8")))
		.map((path) => relative(REPO, path))
		.sort();
}

describe("authorizeCliDeferred's production callers are a closed list, and each records the allow", () => {
	it("scans for the name the guard really exports", async () => {
		const guard = await import("@/lib/authz/guard");
		expect(typeof guard.authorizeCliDeferred).toBe("function");
	});

	it("is named by its definition and the runner rotate-token route, and by nothing else", () => {
		expect(namers()).toEqual([...ALLOWED, DEFINITION].sort());
	});

	it.each(ALLOWED)("%s records the allowed write itself", (file) => {
		expect(readFileSync(join(REPO, file), "utf8")).toMatch(/\brecordActivity\(/);
	});
});
