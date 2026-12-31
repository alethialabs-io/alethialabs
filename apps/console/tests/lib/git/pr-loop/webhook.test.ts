// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The beta seams change (#10663): `pull_request` has ONE registered handler, and it runs every
// consumer — the pull-request loop and previews — for one delivery, even when the first throws.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WebhookContext, WebhookHandler } from "@/lib/git/webhooks/dispatch";

const registered = vi.hoisted(() => new Map<string, WebhookHandler>());
const handlePullRequestEvent = vi.hoisted(() => vi.fn<(ctx: WebhookContext) => Promise<void>>());
const previewOnPullRequest = vi.hoisted(() => vi.fn<(ctx: WebhookContext) => Promise<void>>());

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn() }));
vi.mock("@/lib/git/webhooks/dispatch", () => ({
	registerWebhookHandler: (event: string, handler: WebhookHandler) => registered.set(event, handler),
}));
vi.mock("@/lib/git/pr-loop/pull-request-event", () => ({ handlePullRequestEvent, checkHostFor: vi.fn() }));
vi.mock("@/lib/previews/on-pull-request", () => ({ previewOnPullRequest }));
vi.mock("@/lib/git/github-app/credentials", () => ({ loadAppCredentialsFor: vi.fn() }));
vi.mock("@/lib/git/sync/switch", () => ({ handleSwitchPullRequestClosed: vi.fn() }));
vi.mock("@/lib/git/sync/sync", () => ({ startMergeSync: vi.fn() }));
vi.mock("@/lib/git/pr-loop/design-file-job", () => ({ enqueueDesignFilePlan: vi.fn() }));
vi.mock("@/lib/git/pr-loop/loop-actor", () => ({ loopActor: vi.fn() }));
vi.mock("@/lib/git/pr-loop/store", () => ({
	findManagedProject: vi.fn(),
	installationInstaller: vi.fn(),
	recordCheckRun: vi.fn(),
	supersedeOtherHeads: vi.fn(),
	upsertPullRequest: vi.fn(),
}));

import "@/lib/git/pr-loop/webhook";

/** A delivery context for one `pull_request`; the consumers are mocks, so only its identity matters. */
function fakeContext(): WebhookContext {
	return {
		delivery: {
			provider: "github",
			deliveryId: "d-1",
			event: "pull_request",
			action: "opened",
			installationId: "100",
			payload: {},
		},
		registrationId: null,
		installation: { gitInstallationId: "gi-a", orgId: "org-a", status: "active" },
		repository: null,
	};
}

describe("the combined pull_request handler", () => {
	beforeEach(() => {
		handlePullRequestEvent.mockReset().mockResolvedValue(undefined);
		previewOnPullRequest.mockReset().mockResolvedValue(undefined);
	});

	it("is the one handler registered for pull_request, and runs the loop and previews for one event", async () => {
		const handler = registered.get("pull_request");
		expect(handler).toBeDefined();
		const ctx = fakeContext();
		await handler?.(ctx);
		expect(handlePullRequestEvent).toHaveBeenCalledTimes(1);
		expect(handlePullRequestEvent.mock.calls[0]?.[0]).toBe(ctx);
		expect(previewOnPullRequest).toHaveBeenCalledTimes(1);
		expect(previewOnPullRequest).toHaveBeenCalledWith(ctx);
		expect(handlePullRequestEvent.mock.invocationCallOrder[0]).toBeLessThan(
			previewOnPullRequest.mock.invocationCallOrder[0] ?? 0,
		);
	});

	it("still runs previews when the loop throws, then fails the delivery with the loop's error", async () => {
		const boom = new Error("loop failed");
		handlePullRequestEvent.mockRejectedValue(boom);
		await expect(registered.get("pull_request")?.(fakeContext())).rejects.toBe(boom);
		expect(previewOnPullRequest).toHaveBeenCalledTimes(1);
	});
});
