// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The delete-blocker DECISION (lib/deletion/blockers.ts, #6927): which environments and deployed
// runners block a delete, and how each is resolved. The expectations are written out here, not read
// from the sets the module uses, so a change to the rule has to change this file too.

import { describe, expect, it } from "vitest";
import {
	classifyEnvironment,
	classifyRunner,
	type DeleteBlocker,
	DeleteBlockedError,
	deleteBlockedMessage,
	needsStateRead,
	type StateResources,
} from "@/lib/deletion/blockers";
import { type ProjectStatus, projectStatus } from "@/lib/db/schema/enums";

const EMPTY: StateResources = { kind: "count", count: 0 };
const HOLDS_12: StateResources = { kind: "count", count: 12 };
const UNREADABLE: StateResources = { kind: "unreadable" };
const SHARED: StateResources = { kind: "shared" };

describe("classifyEnvironment", () => {
	it.each(["QUEUED", "PROVISIONING", "DESTROYING"] as const)(
		"%s blocks with wait only — a runner holds the state lock",
		(status) => {
			expect(classifyEnvironment(status, { kind: "not_read" })).toEqual({ resolve: ["wait"], resources: null });
		},
	);

	it("ACTIVE blocks with destroy or release, whatever the state says, and carries its count", () => {
		expect(classifyEnvironment("ACTIVE", { kind: "count", count: 47 })).toEqual({
			resolve: ["destroy", "release"],
			resources: 47,
		});
		expect(classifyEnvironment("ACTIVE", EMPTY)).toEqual({ resolve: ["destroy", "release"], resources: 0 });
		expect(classifyEnvironment("ACTIVE", SHARED)).toEqual({ resolve: ["destroy", "release"], resources: null });
	});

	it("FAILED is decided by the state: resources block, an empty state does not (#6800)", () => {
		expect(classifyEnvironment("FAILED", HOLDS_12)).toEqual({ resolve: ["destroy", "release"], resources: 12 });
		expect(classifyEnvironment("FAILED", EMPTY)).toBeNull();
	});

	it("an unreadable state is never read as empty — it blocks, with both resolutions", () => {
		expect(classifyEnvironment("FAILED", UNREADABLE)).toEqual({ resolve: ["destroy", "release"], resources: null });
		expect(classifyEnvironment("DRAFT", UNREADABLE)).toEqual({ resolve: ["destroy", "release"], resources: null });
	});

	it("a DRAFT over a deployed state blocks: a plan moves a deployed environment back to DRAFT", () => {
		expect(classifyEnvironment("DRAFT", HOLDS_12)).toEqual({ resolve: ["destroy", "release"], resources: 12 });
		expect(classifyEnvironment("DRAFT", EMPTY)).toBeNull();
	});

	it("on a shared Fabric, FAILED blocks and DRAFT does not — the Fabric's state cannot answer for one tenant", () => {
		expect(classifyEnvironment("FAILED", SHARED)).toEqual({ resolve: ["destroy", "release"], resources: null });
		expect(classifyEnvironment("DRAFT", SHARED)).toBeNull();
	});

	it.each(["DESTROYED", "RELEASED"] as const)("%s never blocks, even over a state that lists resources", (status) => {
		expect(classifyEnvironment(status, HOLDS_12)).toBeNull();
	});

	it("a caller that skipped a needed read gets the safe answer", () => {
		expect(classifyEnvironment("FAILED", { kind: "not_read" })).toEqual({
			resolve: ["destroy", "release"],
			resources: null,
		});
	});
});

describe("needsStateRead", () => {
	/** Written out: the statuses whose decision reads the state. */
	const READS: Record<ProjectStatus, boolean> = {
		DRAFT: true,
		QUEUED: false,
		PROVISIONING: false,
		ACTIVE: true,
		FAILED: true,
		DESTROYING: false,
		DESTROYED: false,
		RELEASED: false,
	};

	it.each(projectStatus.enumValues)("%s", (status) => {
		expect(needsStateRead(status)).toBe(READS[status]);
	});
});

describe("classifyRunner", () => {
	it("a deployed runner blocks while its state holds resources, or cannot be read", () => {
		expect(classifyRunner({ kind: "count", count: 9 })).toEqual({ resolve: ["destroy", "release"], resources: 9 });
		expect(classifyRunner(UNREADABLE)).toEqual({ resolve: ["destroy", "release"], resources: null });
		expect(classifyRunner(EMPTY)).toBeNull();
	});
});

/** An environment blocker named `ref`, resolved by `resolve`. */
function env(ref: string, resolve: DeleteBlocker["resolve"] = ["destroy", "release"]): DeleteBlocker {
	const [projectName, environmentName] = ref.split("/");
	return {
		kind: "environment",
		ref,
		projectId: "p",
		projectName,
		projectSlug: projectName,
		environmentId: "e",
		environmentName,
		status: "ACTIVE",
		resources: 1,
		cloudIdentityId: null,
		resolve,
	};
}

describe("deleteBlockedMessage", () => {
	it("names one blocker in the singular", () => {
		expect(deleteBlockedMessage("project", [env("shop/prod")])).toBe(
			"shop/prod blocks deleting this project. Destroy or release it first.",
		);
	});

	it("says a running job has to finish when one of them waits on a job", () => {
		expect(deleteBlockedMessage("organization", [env("shop/prod"), env("shop/staging", ["wait"])])).toBe(
			"shop/prod, shop/staging block deleting this organization. Destroy or release them first. A running job has to finish first.",
		);
	});

	it("names five and counts the rest", () => {
		const seven = Array.from({ length: 7 }, (_unused, i) => env(`shop/env-${i + 1}`));
		const message = deleteBlockedMessage("cloud_account", seven);
		expect(message).toContain("shop/env-5 and 2 more block disconnecting this cloud account.");
		expect(message).not.toContain("env-6");
	});
});

describe("DeleteBlockedError", () => {
	it("carries the code, the kind, the list and the sentence", () => {
		const err = new DeleteBlockedError("environment", [env("shop/qa")]);
		expect(err.code).toBe("delete_blocked");
		expect(err.kind).toBe("environment");
		expect(err.blockers).toHaveLength(1);
		expect(err.message).toBe("shop/qa blocks deleting this environment. Destroy or release it first.");
	});
});
