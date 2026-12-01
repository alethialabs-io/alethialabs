// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G5 (#6879): the values files a design file names are read relative to it, and never from outside
// the repository.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn() }));

import { valuesFilePaths, valuesFileRepoPath } from "@/lib/git/pr-loop/design-file-job";

describe("values files", () => {
	it("finds every non-empty values_file at any depth, once", () => {
		const content = [
			"environments:",
			"  - name: prod",
			"    addons:",
			"      - { id: a, values_file: helm/a.yaml }",
			"      - { id: b, values_file: '' }",
			"      - { id: c, values_file: helm/a.yaml }",
		].join("\n");
		expect(valuesFilePaths(content)).toEqual(["helm/a.yaml"]);
		expect(valuesFilePaths(": : :")).toBeNull();
	});

	it("resolves relative to the design file and refuses anything that leaves the repository", () => {
		expect(valuesFileRepoPath("infra/alethia.yaml", "helm/a.yaml")).toBe("infra/helm/a.yaml");
		expect(valuesFileRepoPath("alethia.yaml", "helm/a.yaml")).toBe("helm/a.yaml");
		expect(valuesFileRepoPath("alethia.yaml", "../etc/passwd")).toBeNull();
		expect(valuesFileRepoPath("infra/alethia.yaml", "../x.yaml")).toBeNull();
		expect(valuesFileRepoPath("alethia.yaml", "/etc/passwd")).toBeNull();
	});
});
