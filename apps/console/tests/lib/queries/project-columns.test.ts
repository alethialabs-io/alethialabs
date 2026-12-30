// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `projectColumns` is what every read that hands a project row out selects. It must leave out the
// create key digests, and nothing else: a column it dropped by mistake would vanish from every page.

import { getTableColumns } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { projects } from "@/lib/db/schema";
import { projectColumns } from "@/lib/queries/project-columns";

describe("projectColumns", () => {
	it("is every projects column except the create key and its request hash", () => {
		const all = Object.keys(getTableColumns(projects));
		expect(all).toContain("create_key_sha256");
		expect(all).toContain("create_request_sha256");
		expect(Object.keys(projectColumns).sort()).toEqual(
			all.filter((c) => c !== "create_key_sha256" && c !== "create_request_sha256").sort(),
		);
	});
});
