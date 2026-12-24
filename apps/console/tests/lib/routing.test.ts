// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveCardParam } from "@/components/design-project/canvas/cards/card-param";
import {
	envDestroyHref,
	envHref,
	globalHref,
	jobDetailHref,
	orgHref,
	PERSONAL_ORG_SLUG,
	pickFreeSlug,
	projectGlobalHref,
	projectHref,
	projectSettingsHref,
	RESERVED_PROJECT_CHILD_SLUGS,
	RESERVED_SLUGS,
} from "@/lib/routing";

// `slugify` no longer lives here (it never did — this module re-exported it). Its tests are in
// tests/lib/slugify.test.ts, against @/lib/utils/slugify.

describe("pickFreeSlug", () => {
	it("returns the base when it's free", () => {
		expect(pickFreeSlug("acme", ["other"])).toBe("acme");
	});

	it("appends -2, -3 … to avoid collisions", () => {
		expect(pickFreeSlug("acme", ["acme"])).toBe("acme-2");
		expect(pickFreeSlug("acme", ["acme", "acme-2"])).toBe("acme-3");
	});

	it("ignores null entries in the taken list", () => {
		expect(pickFreeSlug("acme", [null, null])).toBe("acme");
	});
});

describe("href builders", () => {
	it("build the C2 drilldown paths", () => {
		expect(orgHref("acme")).toBe("/acme");
		expect(globalHref("acme", "settings/billing")).toBe("/acme/~/settings/billing");
		expect(envHref("acme", "api", "env-123")).toBe(
			"/acme/api/architecture?environment_id=env-123",
		);
		expect(projectSettingsHref("acme", "api", "activity")).toBe(
			"/acme/api/settings/activity",
		);
		// The project analogue of globalHref. Its `sub` is a RESERVED project-child segment, which
		// is what keeps it from colliding with an environment name.
		expect(projectGlobalHref("acme", "api", "jobs")).toBe("/acme/api/jobs");
		for (const sub of RESERVED_PROJECT_CHILD_SLUGS) {
			expect(projectGlobalHref("acme", "api", sub)).toBe(`/acme/api/${sub}`);
		}
	});

	it("targets a project's Architecture directly (not the bare /{org}/{project})", () => {
		// In-app project links point at the final destination so a client navigation never makes
		// Next's Router process the bare-URL server redirect mid-nav — that mid-nav redirect threw
		// "Rendered more hooks than during the previous render" on soft clicks (fine on hard reload).
		expect(projectHref("acme", "api")).toBe("/acme/api/architecture");
	});
});

describe("RESERVED_PROJECT_CHILD_SLUGS", () => {
	it("reserves 'settings' so it can't shadow the project settings route", () => {
		expect(RESERVED_PROJECT_CHILD_SLUGS).toContain("settings");
	});

	it("keeps a generated project slug off the reserved segments", () => {
		// createProject passes existing slugs + the reserved set to pickFreeSlug.
		expect(pickFreeSlug("settings", [...RESERVED_PROJECT_CHILD_SLUGS])).toBe("settings-2");
	});
});

describe("RESERVED_SLUGS", () => {
	it("reserves the personal scope and console route shadows", () => {
		expect(PERSONAL_ORG_SLUG).toBe("~");
		for (const s of ["~", "dashboard", "api", "auth", "docs", "news", "blog", "home"]) {
			expect(RESERVED_SLUGS.has(s)).toBe(true);
		}
	});

	it("does not reserve an ordinary org slug", () => {
		expect(RESERVED_SLUGS.has("acme")).toBe(false);
	});
});

describe("envDestroyHref (#9286)", () => {
	it("is the environment's board with its settings open", () => {
		expect(envDestroyHref("acme", "api", "env 1")).toBe(
			"/acme/api/architecture?environment_id=env%201&card=env-settings",
		);
	});

	it("names a card the board opens as the environment's settings, on the tab that holds Destroy", () => {
		const card = new URL(envDestroyHref("acme", "api", "env-1"), "https://x.test").searchParams.get("card");
		// `configure` is the settings card's default (first) tab, and DestroyEnvironmentZone sits there.
		expect(resolveCardParam(card)).toEqual({ subject: { kind: "environment" }, tab: null });
	});
});

describe("jobDetailHref", () => {
	it("is the job's own page, which the [id] route serves", () => {
		expect(jobDetailHref("acme", "job-7")).toBe("/acme/~/jobs/job-7");
		expect(statSync(join(process.cwd(), "app/(private)/[org]/~/jobs/[id]/page.tsx")).isFile()).toBe(true);
	});

	// The jobs LIST reads no `job` parameter, so `~/jobs?job=<id>` drops the reader on every job in
	// the organization. The board's "View log" and "Open the job" links and the Activity card built
	// exactly that address; this keeps the shape from coming back.
	it("is the only way a component links one job: nothing builds `~/jobs?job=`", () => {
		const offenders: string[] = [];
		const walk = (dir: string) => {
			for (const name of readdirSync(dir)) {
				if (name === "node_modules" || name.startsWith(".")) continue;
				const path = join(dir, name);
				if (statSync(path).isDirectory()) walk(path);
				else if (/\.(ts|tsx)$/.test(name) && readFileSync(path, "utf8").includes("/jobs?job=")) offenders.push(path);
			}
		};
		for (const root of ["app", "components", "lib"]) walk(join(process.cwd(), root));
		expect(offenders).toEqual([]);
	});
});
