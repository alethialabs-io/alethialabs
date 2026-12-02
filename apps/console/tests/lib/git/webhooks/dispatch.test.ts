// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G2: the dispatcher resolves the tenant from the installation id inside the verified payload,
// for the App that signed it, and re-checks the repository against THAT installation. An event for
// an installation this console has not bound, or naming a repository the installation does not hold,
// reaches no handler.

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import type { VerifiedWebhookDelivery } from "@/lib/git/provider/git-provider";
import type { ResolvedInstallation } from "@/lib/git/webhooks/deliveries";
import {
	type DispatchDeps,
	dispatchDelivery,
	registerWebhookHandler,
	repositoryIdOf,
	unregisterWebhookHandler,
} from "@/lib/git/webhooks/dispatch";

const ORG_A: ResolvedInstallation = { gitInstallationId: "gi-a", orgId: "org-a", status: "active" };

/** A verified delivery of `event` for installation `installationId`. */
function delivery(event: string, installationId: string | null, payload: object = {}): VerifiedWebhookDelivery {
	return { provider: "github", deliveryId: "d-1", event, action: "opened", installationId, payload };
}

/** Lookups answering from fixed rows: installation "100" is org A's, holding repository "7". */
function deps(installation: ResolvedInstallation | null = ORG_A): DispatchDeps {
	return {
		findInstallation: vi.fn(async (_registrationId: string | null, id: string) => (id === "100" ? installation : null)),
		findInstallationRepository: vi.fn(async (gitInstallationId: string, repoId: string) =>
			gitInstallationId === "gi-a" && repoId === "7" ? { id: "r-7", providerRepoId: "7", fullName: "acme/app" } : null,
		),
	};
}

afterEach(() => {
	unregisterWebhookHandler("pull_request");
	unregisterWebhookHandler("installation");
});

describe("dispatchDelivery", () => {
	it("runs the event's handler with the resolved installation and repository", async () => {
		const handler = vi.fn(async () => {});
		registerWebhookHandler("pull_request", handler);
		const d = delivery("pull_request", "100", { repository: { id: 7 } });
		const lookups = deps();
		const result = await dispatchDelivery(d, null, lookups);
		expect(result).toEqual({ outcome: "processed", installation: ORG_A });
		expect(lookups.findInstallation).toHaveBeenCalledWith(null, "100");
		expect(handler).toHaveBeenCalledWith({
			delivery: d,
			registrationId: null,
			installation: ORG_A,
			repository: { id: "r-7", providerRepoId: "7", fullName: "acme/app" },
		});
	});

	it("an installation this console never bound reaches no handler", async () => {
		const handler = vi.fn(async () => {});
		registerWebhookHandler("pull_request", handler);
		const result = await dispatchDelivery(delivery("pull_request", "999", { repository: { id: 7 } }), null, deps());
		expect(result).toEqual({ outcome: "ignored", reason: "unbound_installation", installation: null });
		expect(handler).not.toHaveBeenCalled();
	});

	it("an owner's approval of an install request ends the request for that account, and binds nothing", async () => {
		const handler = vi.fn(async () => {});
		registerWebhookHandler("installation", handler);
		const resolveInstallRequests = vi.fn(async () => 1);
		const lookups = { ...deps(), resolveInstallRequests };
		const created = { ...delivery("installation", "999", { installation: { id: 999, account: { id: 7 } } }), action: "created" };
		expect(await dispatchDelivery(created, "reg-1", lookups)).toEqual({
			outcome: "ignored",
			reason: "unbound_installation",
			installation: null,
		});
		expect(resolveInstallRequests).toHaveBeenCalledWith("reg-1", "7");
		expect(handler).not.toHaveBeenCalled();
		// Any other unbound event, or a created one without an account, resolves nothing.
		resolveInstallRequests.mockClear();
		await dispatchDelivery({ ...created, action: "deleted" }, null, lookups);
		await dispatchDelivery({ ...created, payload: {} }, null, lookups);
		await dispatchDelivery(delivery("pull_request", "999", { installation: { account: { id: 7 } } }), null, lookups);
		expect(resolveInstallRequests).not.toHaveBeenCalled();
	});

	it("a repository the installation does not hold — say, another org's — reaches no handler", async () => {
		const handler = vi.fn(async () => {});
		registerWebhookHandler("pull_request", handler);
		const result = await dispatchDelivery(delivery("pull_request", "100", { repository: { id: 8 } }), null, deps());
		expect(result).toEqual({ outcome: "ignored", reason: "repository_not_in_installation", installation: ORG_A });
		expect(handler).not.toHaveBeenCalled();
	});

	it("a suspended installation drives nothing but its own lifecycle events", async () => {
		const pr = vi.fn(async () => {});
		const lifecycle = vi.fn(async () => {});
		registerWebhookHandler("pull_request", pr);
		registerWebhookHandler("installation", lifecycle);
		const suspended = deps({ ...ORG_A, status: "suspended" });
		expect(await dispatchDelivery(delivery("pull_request", "100", { repository: { id: 7 } }), null, suspended)).toMatchObject({
			outcome: "ignored",
			reason: "installation_not_active",
		});
		expect(await dispatchDelivery(delivery("installation", "100"), null, suspended)).toMatchObject({ outcome: "processed" });
		expect(pr).not.toHaveBeenCalled();
		expect(lifecycle).toHaveBeenCalledTimes(1);
	});

	it("a delivery naming no installation, or an event with no handler, is ignored", async () => {
		expect(await dispatchDelivery(delivery("ping", null), null, deps())).toEqual({
			outcome: "ignored",
			reason: "no_installation",
			installation: null,
		});
		expect(await dispatchDelivery(delivery("star", "100"), null, deps())).toEqual({
			outcome: "ignored",
			reason: "no_handler",
			installation: ORG_A,
		});
	});

	it("a handler's failure propagates, so the delivery is recorded failed", async () => {
		registerWebhookHandler("pull_request", async () => {
			throw new Error("boom");
		});
		await expect(dispatchDelivery(delivery("pull_request", "100"), null, deps())).rejects.toThrow("boom");
	});
});

describe("repositoryIdOf", () => {
	it("reads repository.id as text, and nothing else", () => {
		expect(repositoryIdOf({ repository: { id: 7, full_name: "acme/app" } })).toBe("7");
		expect(repositoryIdOf({ repository: { full_name: "acme/app" } })).toBeNull();
		expect(repositoryIdOf({ repository: { id: "7" } })).toBeNull();
		expect(repositoryIdOf({})).toBeNull();
	});
});
