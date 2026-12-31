// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The beta seams change (#10663): `push` has ONE registered handler, and it runs every consumer —
// the re-scan and ship on push — for one delivery, even when the first throws.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WebhookContext, WebhookHandler } from "@/lib/git/webhooks/dispatch";

const registered = vi.hoisted(() => new Map<string, WebhookHandler>());
const handlePushEvent = vi.hoisted(() => vi.fn<(ctx: WebhookContext) => Promise<void>>());
const shipOnPush = vi.hoisted(() => vi.fn<(ctx: WebhookContext) => Promise<void>>());

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn() }));
vi.mock("@/lib/git/webhooks/dispatch", () => ({
	registerWebhookHandler: (event: string, handler: WebhookHandler) => registered.set(event, handler),
}));
vi.mock("@/lib/git/rescan/push", () => ({ handlePushEvent }));
vi.mock("@/lib/delivery/ship-on-push", () => ({ shipOnPush }));
vi.mock("@/lib/git/rescan/rescan", () => ({ planAllowsRescan: vi.fn(), queueRescan: vi.fn() }));
vi.mock("@/lib/git/rescan/store", () => ({
	findSourcesByRepository: vi.fn(),
	hasOutstandingRescan: vi.fn(),
	stampRepositoryPushed: vi.fn(),
}));
vi.mock("@/lib/git/pr-loop/loop-actor", () => ({ loopActor: vi.fn() }));
vi.mock("@/lib/git/pr-loop/store", () => ({ installationInstaller: vi.fn() }));

import "@/lib/git/rescan/webhook";

/** A delivery context for one `push`; the consumers are mocks, so only its identity matters. */
function fakeContext(): WebhookContext {
	return {
		delivery: { provider: "github", deliveryId: "d-1", event: "push", action: null, installationId: "100", payload: {} },
		registrationId: null,
		installation: { gitInstallationId: "gi-a", orgId: "org-a", status: "active" },
		repository: null,
	};
}

describe("the combined push handler", () => {
	beforeEach(() => {
		handlePushEvent.mockReset().mockResolvedValue(undefined);
		shipOnPush.mockReset().mockResolvedValue(undefined);
	});

	it("is the one handler registered for push, and runs the re-scan and ship on push for one event", async () => {
		const handler = registered.get("push");
		expect(handler).toBeDefined();
		const ctx = fakeContext();
		await handler?.(ctx);
		expect(handlePushEvent).toHaveBeenCalledTimes(1);
		expect(handlePushEvent.mock.calls[0]?.[0]).toBe(ctx);
		expect(shipOnPush).toHaveBeenCalledTimes(1);
		expect(shipOnPush).toHaveBeenCalledWith(ctx);
		expect(handlePushEvent.mock.invocationCallOrder[0]).toBeLessThan(shipOnPush.mock.invocationCallOrder[0] ?? 0);
	});

	it("still ships when the re-scan throws, then fails the delivery with the re-scan's error", async () => {
		const boom = new Error("re-scan failed");
		handlePushEvent.mockRejectedValue(boom);
		await expect(registered.get("push")?.(fakeContext())).rejects.toBe(boom);
		expect(shipOnPush).toHaveBeenCalledTimes(1);
	});
});
