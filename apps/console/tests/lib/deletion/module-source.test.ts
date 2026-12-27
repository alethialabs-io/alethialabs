// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The module source a handover bundle carries (lib/deletion/module-source.ts, #6927), read from the
// repository's own templates: every file under `module/`, the lock file at the root, tofu's working
// directories skipped, and nothing for a cloud with no template or a slug that is not one.

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { templateModule } from "@/lib/deletion/module-source";

describe("templateModule", () => {
	it("reads the aws template: files under module/, the lock file apart", () => {
		const { module, lock } = templateModule("aws");
		expect(module.length).toBeGreaterThan(0);
		expect(module.every((f) => f.path.startsWith("module/"))).toBe(true);
		expect(module.some((f) => f.path.endsWith(".tf"))).toBe(true);
		expect(module.some((f) => f.path.includes(".terraform/"))).toBe(false);
		expect(lock?.path).toBe(".terraform.lock.hcl");
	});

	it("reads the civo template, which ships its own lock file", () => {
		const { module, lock } = templateModule("civo");
		expect(module.some((f) => f.path === "module/cluster.tf")).toBe(true);
		expect(lock?.path).toBe(".terraform.lock.hcl");
	});

	it("gives nothing for a cloud with no template, or a slug that would leave the templates", () => {
		expect(templateModule("digitalocean")).toEqual({ module: [], lock: null });
		expect(templateModule("../../../etc")).toEqual({ module: [], lock: null });
	});
});
