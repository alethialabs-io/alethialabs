// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G12 (#6887): the `push` handler of a re-scan on push.
//   - A push to the branch a source follows queues ONE scan of that commit, as the loop's actor.
//   - Nothing is queued for: another branch, a tag, a deleted branch, a commit already scanned, a
//     project that did not opt in, a UI-managed or never-synced project, the Hobby plan, an installer
//     who no longer acts in the org, or a source with a re-scan still outstanding.
//   - One source's refused scan does not stop the others.
//   - The sources are looked up by the repository row and org the dispatcher resolved.

import { describe, expect, it, vi } from "vitest";
import type { Actor } from "@/lib/authz/types";
import { handlePushEvent, type PushEventDeps, pushRescans } from "@/lib/git/rescan/push";
import type { RescanSource } from "@/lib/git/rescan/store";
import type { WebhookContext } from "@/lib/git/webhooks/dispatch";

const ORG = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const AFTER = "b".repeat(40);
const ACTOR: Actor = { userId: "u-installer", orgId: ORG, credential: "cli_session" } as unknown as Actor;

/** A source that a push of `main` at {@link AFTER} re-scans, with `over` changed. */
function source(over: Partial<RescanSource> = {}): RescanSource {
	return {
		sourceId: "s-1",
		projectId: "p-1",
		orgId: ORG,
		repoUrl: "https://github.com/acme/shop",
		ref: null,
		scanPath: "",
		lastScannedSha: "a".repeat(40),
		rescanOnPush: true,
		managementMode: "git",
		synced: true,
		defaultBranch: "main",
		gitInstallationId: "gi-1",
		...over,
	};
}

/** A push delivery for `payload` on the resolved repository row `repo-row-1`. */
function ctx(payload: unknown, repository: WebhookContext["repository"] = { id: "repo-row-1", providerRepoId: "5", fullName: "acme/shop" }): WebhookContext {
	return {
		delivery: { deliveryId: "d-1", event: "push", action: null, installationId: "99", payload },
		registrationId: null,
		installation: { gitInstallationId: "gi-1", orgId: ORG, status: "active" },
		repository,
	} as unknown as WebhookContext;
}

/** Deps answering `sources`, with every check passing unless overridden. */
function deps(sources: RescanSource[], over: Partial<PushEventDeps> = {}): PushEventDeps & { queued: Array<[string, string]> } {
	const queued: Array<[string, string]> = [];
	return {
		queued,
		findSources: vi.fn(async () => sources),
		planAllowsRescan: vi.fn(async () => true),
		installedBy: vi.fn(async () => "u-installer"),
		loopActor: vi.fn(async () => ACTOR),
		hasOutstandingRescan: vi.fn(async () => false),
		queueRescan: vi.fn(async (_actor: Actor, s: RescanSource, sha: string) => {
			queued.push([s.sourceId, sha]);
		}),
		stampPushed: vi.fn(async () => undefined),
		...over,
	};
}

const PUSH = { ref: "refs/heads/main", after: AFTER, before: "a".repeat(40) };

describe("handlePushEvent", () => {
	it("stamps the repository as pushed to, even when no source follows it", async () => {
		const d = deps([]);
		await handlePushEvent(ctx({ ...PUSH, ref: "refs/tags/v1" }), d);
		expect(d.stampPushed).toHaveBeenCalledWith("repo-row-1", expect.any(Date));
		expect(d.findSources).not.toHaveBeenCalled();
	});

	it("a stamp that fails does not stop the re-scan", async () => {
		const d = deps([source()], { stampPushed: vi.fn(async () => Promise.reject(new Error("db down"))) });
		await handlePushEvent(ctx(PUSH), d);
		expect(d.queued).toEqual([["s-1", AFTER]]);
	});

	it("queues one scan of the pushed commit, as the loop's actor, for a source that follows the branch", async () => {
		const d = deps([source()]);
		await handlePushEvent(ctx(PUSH), d);
		expect(d.findSources).toHaveBeenCalledWith("repo-row-1", ORG);
		expect(d.loopActor).toHaveBeenCalledWith("u-installer", ORG);
		expect(d.queued).toEqual([["s-1", AFTER]]);
	});

	it("follows a source's own ref instead of the default branch", async () => {
		const d = deps([source({ ref: "release" }), source({ sourceId: "s-2" })]);
		await handlePushEvent(ctx({ ...PUSH, ref: "refs/heads/release" }), d);
		expect(d.queued).toEqual([["s-1", AFTER]]);
	});

	it.each([
		["a tag push", { ...PUSH, ref: "refs/tags/v1" }],
		["another branch", { ...PUSH, ref: "refs/heads/feature" }],
		["a deleted branch", { ...PUSH, deleted: true }],
		["an all-zero head", { ...PUSH, after: "0".repeat(40) }],
		["a malformed payload", { ref: 1 }],
	])("queues nothing for %s", async (_label, payload) => {
		const d = deps([source()]);
		await handlePushEvent(ctx(payload), d);
		expect(d.queued).toEqual([]);
	});

	it.each([
		["a commit already scanned", { lastScannedSha: AFTER }],
		["a project that did not opt in", { rescanOnPush: false }],
		["a UI-managed project", { managementMode: "ui" as const }],
		["a project never synced", { synced: false }],
	])("queues nothing for %s", async (_label, over) => {
		const d = deps([source(over)]);
		await handlePushEvent(ctx(PUSH), d);
		expect(d.queued).toEqual([]);
		expect(d.planAllowsRescan).not.toHaveBeenCalled();
	});

	it("refuses the Hobby plan whatever the column says", async () => {
		const d = deps([source()], { planAllowsRescan: vi.fn(async () => false) });
		await handlePushEvent(ctx(PUSH), d);
		expect(d.planAllowsRescan).toHaveBeenCalledWith(ORG);
		expect(d.queued).toEqual([]);
	});

	it("queues nothing when the installer no longer acts in the org", async () => {
		const d = deps([source()], { loopActor: vi.fn(async () => null) });
		await handlePushEvent(ctx(PUSH), d);
		expect(d.queued).toEqual([]);
		const gone = deps([source()], { installedBy: vi.fn(async () => null) });
		await handlePushEvent(ctx(PUSH), gone);
		expect(gone.queued).toEqual([]);
	});

	it("debounces: one outstanding re-scan per source", async () => {
		const d = deps([source(), source({ sourceId: "s-2" })], {
			hasOutstandingRescan: vi.fn(async (_u: string, s: RescanSource) => s.sourceId === "s-1"),
		});
		await handlePushEvent(ctx(PUSH), d);
		expect(d.queued).toEqual([["s-2", AFTER]]);
	});

	it("a refused scan costs only its own source", async () => {
		const d = deps([source(), source({ sourceId: "s-2" })]);
		d.queueRescan = vi.fn(async (_a: Actor, s: RescanSource, sha: string) => {
			if (s.sourceId === "s-1") throw new Error("daily scan cap");
			d.queued.push([s.sourceId, sha]);
		});
		await handlePushEvent(ctx(PUSH), d);
		expect(d.queued).toEqual([["s-2", AFTER]]);
	});

	it("does nothing for an event that names no repository", async () => {
		const d = deps([source()]);
		await handlePushEvent(ctx(PUSH, null), d);
		expect(d.findSources).not.toHaveBeenCalled();
	});
});

describe("pushRescans", () => {
	it("is the per-source condition", () => {
		expect(pushRescans(source(), "main", AFTER)).toBe(true);
		expect(pushRescans(source(), "main", "a".repeat(40))).toBe(false);
	});
});
