// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The caller refusals of a create (lib/projects/create-refusals.ts) and what the CREATED row records
// about the caller (lib/projects/created-audit.ts): three fixes, three codes, and only the create
// guard's own refusal is answered at all.

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { ForbiddenError } from "@/lib/authz/types";
import {
	CREATE_FORBIDDEN_SENTENCE,
	CREATE_PROJECT_LIST_SENTENCE,
	CREATE_READ_ONLY_SENTENCE,
	CREATE_SCOPE_SENTENCE,
	createRefusalFor,
} from "@/lib/projects/create-refusals";
import { projectCreatedChanges, surfaceOf } from "@/lib/projects/created-audit";

describe("createRefusalFor", () => {
	it.each([
		["no_relation", "forbidden", CREATE_FORBIDDEN_SENTENCE],
		[undefined, "forbidden", CREATE_FORBIDDEN_SENTENCE],
		["plan_lapsed_read_only", "read_only", CREATE_READ_ONLY_SENTENCE],
		["insufficient_scope", "scope", CREATE_SCOPE_SENTENCE],
		["project_not_permitted", "scope", CREATE_PROJECT_LIST_SENTENCE],
	])("answers the create guard's %s as %s", (reason, code, error) => {
		expect(createRefusalFor(new ForbiddenError("create", { type: "project" }, reason))).toEqual({ code, error });
	});

	it("names the missing scope", () => {
		expect(CREATE_SCOPE_SENTENCE).toContain("design scope");
	});

	it.each([
		["another action", new ForbiddenError("edit", { type: "project", id: "p1" })],
		["another resource", new ForbiddenError("create", { type: "cloud_identity" })],
	])("answers nothing for %s, which the caller rethrows", (_label, err) => {
		expect(createRefusalFor(err)).toBeNull();
	});
});

describe("the CREATED row's caller", () => {
	it.each([
		["session", "console"],
		["agent_in_app", "assistant"],
		["agent_oauth", "mcp"],
		["cli_session", "cli"],
		["service_token", "cli"],
	] as const)("files a %s credential under the %s surface", (credential, surface) => {
		expect(surfaceOf(credential)).toBe(surface);
	});

	it("records which credential acted, and nothing when there is no reference", () => {
		const base = {
			projectId: "p1",
			userId: "u1",
			projectName: "shop",
			environmentStage: "production",
			environmentId: "e1",
			credential: "service_token" as const,
			surface: "cli" as const,
		};
		expect(projectCreatedChanges({ ...base, credentialRef: "tok-1" }).credential_ref).toBe("tok-1");
		expect("credential_ref" in projectCreatedChanges(base)).toBe(false);
	});
});
